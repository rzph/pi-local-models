import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { autoselectLoadedModel } from "./autoselect.ts";
import { getAgentDir } from "./config.ts";
import {
	registerDiscoveredProviders,
	scanLocalEndpoints,
	type DiscoveredEndpoint,
} from "./discovery.ts";
import { defaultExecRunner, errorDetail } from "./exec.ts";
import type { LocalModelManager } from "./manager.ts";
import type {
	NotifySink,
	PiAutocompleteItem,
	PiContext,
	PiExtensionAPI,
} from "./types.ts";

function formatCtx(ctx?: number): string {
	if (!ctx) return "";
	return ctx >= 1024 ? ` ${Math.round(ctx / 1024)}K` : ` ${ctx}`;
}

export interface CommandDeps {
	getManager: () => LocalModelManager;
	getDiscovered: () => DiscoveredEndpoint[];
	setDiscovered: (eps: DiscoveredEndpoint[]) => void;
	registeredDynamicProviders: Set<string>;
	makeSink: (ctx: PiContext) => NotifySink;
}

export function registerLocalModelsCommand(pi: PiExtensionAPI, deps: CommandDeps): void {
	if (!pi.registerCommand) return;

	pi.registerCommand("local-models", {
		description: "Inspect, start, stop, detect, or scan local/LAN/Tailscale LLM servers (VRAM-safe)",
		getArgumentCompletions: (prefix: string): PiAutocompleteItem[] => {
			const trimmed = prefix.trimStart();
			const subcommands: PiAutocompleteItem[] = [
				{ value: "status", label: "status", description: "Show live status of configured & discovered servers" },
				{ value: "detect", label: "detect", description: "Select the model currently loaded in VRAM" },
				{ value: "scan", label: "scan [lan|tailscale|all]", description: "Scan localhost (or LAN / Tailscale) for running servers" },
				{ value: "start ", label: "start [server[:model]]", description: "Start a configured server (VRAM-exclusive)" },
				{ value: "stop ", label: "stop [server|all]", description: "Stop one or all managed servers to free VRAM" },
				{ value: "init", label: "init", description: "Generate a starter ~/.pi/agent/local-models.json" },
			];

			if (trimmed.startsWith("scan ")) {
				const rest = trimmed.slice(5);
				const scopes: PiAutocompleteItem[] = [
					{ value: "scan lan", label: "lan", description: "Scan localhost + LAN neighbors (ARP)" },
					{ value: "scan tailscale", label: "tailscale", description: "Scan localhost + online Tailscale peers" },
					{ value: "scan all", label: "all", description: "Scan localhost + LAN + Tailscale peers" },
				];
				return scopes.filter((s) => s.label.startsWith(rest));
			}

			if (trimmed.startsWith("start ") || trimmed.startsWith("stop ")) {
				const [cmd, rest = ""] = trimmed.split(/\s+/, 2);
				const items: PiAutocompleteItem[] = [];
				if (cmd === "stop") {
					items.push({ value: "stop all", label: "all", description: "Stop every configured server" });
				}
				for (const srv of deps.getManager().config.servers) {
					items.push({
						value: `${cmd} ${srv.id}`,
						label: srv.id,
						description: `${srv.adapter} (${srv.provider})`,
					});
				}
				return items.filter((i) => i.label.startsWith(rest));
			}

			return subcommands.filter((s) => s.value.startsWith(trimmed));
		},

		handler: async (rawArgs: string, ctx: PiContext) => {
			const manager = deps.getManager();
			const sink = deps.makeSink(ctx);
			const parts = rawArgs.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] || "status").toLowerCase();
			const arg = parts[1];

			if (sub === "status") {
				const units = await manager.inspectAll();
				const lines: string[] = [];
				const cfgLabel = manager.config.configPath ?? "(zero-config discovery mode)";
				lines.push(`Config: ${cfgLabel}`);
				if (units.length === 0 && deps.getDiscovered().length === 0) {
					lines.push(
						"No configured or running local LLM servers found. Please run /skill:setup-local-models or /local-models init if you want to do it yourself.",
					);
				} else {
					for (const u of units) {
						const icon = u.state === "ready" ? "●" : u.state === "starting" ? "◐" : "○";
						const modelPart = u.modelId ? `${u.provider}/${u.modelId}` : u.provider;
						const ctxPart = formatCtx(u.contextWindow);
						const detailPart = u.detail ? ` [${u.detail}]` : "";
						lines.push(`${icon} ${u.serverId}: ${modelPart} — ${u.state}${ctxPart}${detailPart}`);
					}
					for (const ep of deps.getDiscovered()) {
						const loc =
							ep.source === "localhost"
								? `:${ep.port}`
								: `${ep.source} ${ep.hostLabel || ep.host}:${ep.port}`;
						for (const m of ep.probe.models) {
							const st = m.loaded === false ? "installed" : "ready";
							const icon = m.loaded === false ? "○" : "●";
							lines.push(`${icon} [discovered ${loc}] ${ep.providerName}/${m.id} — ${st}${formatCtx(m.contextWindow)} (${ep.probe.backend})`);
						}
					}
				}
				sink.notify(lines.join("\n"), "info");
				return;
			}

			if (sub === "detect" || sub === "select") {
				const result = await autoselectLoadedModel(pi, manager, ctx, sink, {
					force: true,
					discovered: deps.getDiscovered(),
				});
				if (result.alreadySelected && result.selected) {
					sink.notify(`Already using loaded model: ${result.selected.provider}/${result.selected.id}`, "info");
				} else if (!result.switched) {
					sink.notify(`No loaded local model detected (${result.reasonSkipped ?? "none"}).`, "warning");
				}
				return;
			}

			if (sub === "scan") {
				const scope = (arg || "").toLowerCase();
				const scanLan = scope === "lan" || scope === "all" ? true : undefined;
				const scanTailscale = scope === "tailscale" || scope === "all" ? true : undefined;
				const scopeLabel = scope ? ` (${scope})` : "";

				sink.setStatus(`⏳ Scanning LLM ports${scopeLabel}…`);
				try {
					const found = await scanLocalEndpoints(
						manager.config.discovery,
						manager.config.servers,
						{ scanLan, scanTailscale },
					);
					deps.setDiscovered(found);
					if (manager.config.discovery.registerProviders) {
						registerDiscoveredProviders(pi, found, deps.registeredDynamicProviders);
					}
					if (found.length === 0) {
						const hint =
							manager.config.servers.length === 0
								? " Please run /skill:setup-local-models or /local-models init if you want to do it yourself."
								: "";
						sink.notify(
							`No unmanaged local servers found on ports ${manager.config.discovery.ports.join(", ")}${scopeLabel}.${hint}`,
							"info",
						);
					} else {
						const summary = found
							.map((ep) => {
								const where = ep.source === "localhost" ? `:${ep.port}` : `${ep.hostLabel || ep.host}:${ep.port}`;
								return `${ep.providerName} (${where}, ${ep.probe.backend}, ${ep.probe.models.length} model(s))`;
							})
							.join("; ");
						sink.notify(`Discovered: ${summary}`, "info");
					}
				} finally {
					sink.setStatus(undefined);
				}
				return;
			}

			if (sub === "start") {
				if (!arg) {
					const current = ctx.model;
					if (!current?.provider) {
						sink.notify("Usage: /local-models start [server[:model]]", "warning");
						return;
					}
					const matched = manager.findServerForModel(current);
					if (!matched) {
						sink.notify(
							`Current model (${current.provider}/${current.id ?? "?"}) is not managed by local-models.json.`,
							"warning",
						);
						return;
					}
					await manager.ensureReady(current, sink);
					return;
				}
				// Split on first colon only so Ollama-style model IDs like `ollama:qwen3:8b` stay intact.
				const colonIdx = arg.indexOf(":");
				const serverKey = colonIdx >= 0 ? arg.slice(0, colonIdx) : arg;
				const explicitModel = colonIdx >= 0 && colonIdx + 1 < arg.length ? arg.slice(colonIdx + 1) : undefined;
				const srv = manager.config.servers.find(
					(s) => s.id === serverKey || s.provider === serverKey,
				);
				if (!srv) {
					sink.notify(`Unknown server "${serverKey}".`, "error");
					return;
				}
				await manager.ensureReady(
					{ provider: srv.provider, id: explicitModel ?? srv.models?.[0] },
					sink,
				);
				return;
			}

			if (sub === "stop") {
				const target = arg || "all";
				const { stoppedIds, notFound } = await manager.stopServers(target, sink);
				if (notFound) {
					sink.notify(`Unknown server "${target}".`, "error");
				} else if (stoppedIds.length === 0) {
					sink.notify(`No running servers to stop (${target}).`, "info");
				} else {
					sink.notify(`Stopped: ${stoppedIds.join(", ")}`, "info");
				}
				return;
			}

			if (sub === "init") {
				const targetPath = join(getAgentDir(), "local-models.json");
				if (existsSync(targetPath)) {
					sink.notify(`Config already exists at ${targetPath}`, "warning");
					return;
				}
				try {
					const hasStrata = (await defaultExecRunner.exec("strata", ["--version"], { timeoutMs: 3_000 })).exitCode === 0;
					const servers: Record<string, unknown>[] = [];
					if (hasStrata) {
						servers.push({
							id: "strata",
							provider: "strata",
							adapter: "strata-runtime",
							vramGroup: "gpu0",
							exclusive: true,
							stopOnExit: false,
							cooldownMs: 2000,
							baseUrl: "http://127.0.0.1:8080/v1",
						});
					}
					const starter = {
						autoselect: {
							enabled: true,
							onReasons: ["startup", "new"],
							preferReadyOverStarting: true,
						},
						discovery: {
							enabled: !hasStrata,
							ports: [8080, 8081, 1234, 11434, 8000, 30000],
							scanLan: false,
							scanTailscale: false,
						},
						servers,
					};
					mkdirSync(dirname(targetPath), { recursive: true });
					writeFileSync(targetPath, `${JSON.stringify(starter, null, 2)}\n`, "utf8");
					sink.notify(`Created starter config at ${targetPath}. Run /reload to apply.`, "info");
				} catch (err) {
					sink.notify(`Failed to create ${targetPath}: ${errorDetail(err)}`, "error");
				}
				return;
			}

			sink.notify(
				"Usage: /local-models [status | detect | scan [lan|tailscale|all] | start [server[:model]] | stop [server|all] | init]",
				"info",
			);
		},
	});
}
