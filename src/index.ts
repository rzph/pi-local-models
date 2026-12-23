import { autoselectLoadedModel } from "./autoselect.ts";
import { registerLocalModelsCommand } from "./commands.ts";
import { findProjectConfigPath, loadConfig, type LoadConfigOptions } from "./config.ts";
import { syncLiveContextWindow } from "./context-sync.ts";
import {
	registerDiscoveredProviders,
	scanLocalEndpoints,
	type DiscoveredEndpoint,
} from "./discovery.ts";
import { LocalModelManager } from "./manager.ts";
import type {
	LocalModelsConfig,
	ModelRef,
	NotifyLevel,
	NotifySink,
	PiContext,
	PiExtensionAPI,
} from "./types.ts";

const STATUS_KEY = "local-models";

function makeSink(ctx?: PiContext): NotifySink {
	return {
		notify(message: string, level: NotifyLevel = "info") {
			try {
				ctx?.ui?.notify?.(message, level);
			} catch {
				// Ignore UI notification errors in non-interactive modes
			}
		},
		setStatus(text: string | undefined) {
			try {
				ctx?.ui?.setStatus?.(STATUS_KEY, text);
			} catch {
				// Ignore status bar errors in non-interactive modes
			}
		},
	};
}

export async function createLocalModelsExtension(
	pi: PiExtensionAPI,
	loadOptions: LoadConfigOptions = {},
): Promise<{ getManager: () => LocalModelManager }> {
	let config: LocalModelsConfig;
	try {
		config = loadConfig(loadOptions);
	} catch (err) {
		process.stderr.write(`[pi-local-models] Failed to load config: ${String(err)}\n`);
		// Fall back to zero-config discovery rather than crashing Pi startup.
		config = loadConfig({ ...loadOptions, explicitPath: "__nonexistent__" });
	}

	let manager = new LocalModelManager(config);
	const registeredDynamicProviders = new Set<string>();
	const registeredConfiguredProviders = new Set<string>();
	let discovered: DiscoveredEndpoint[] = [];
	let discoveredAtLoadMs = 0;
	let setupHintShown = false;
	const untrustedProjectNotified = new Set<string>();

	// 1. Register dynamic providers at extension load (available for --list-models & startup selection).
	try {
		await manager.registerConfiguredProviders(pi, registeredConfiguredProviders);
	} catch {
		// Best effort at load time
	}

	if (config.discovery.enabled) {
		try {
			discovered = await scanLocalEndpoints(config.discovery, config.servers);
			discoveredAtLoadMs = Date.now();
			if (config.discovery.registerProviders && discovered.length > 0) {
				registerDiscoveredProviders(pi, discovered, registeredDynamicProviders);
			}
		} catch {
			// Best effort at load time
		}
	}

	// Helper: if a trusted project has `.pi/local-models.json`, load it cleanly.
	async function maybeLoadProjectConfig(ctx: PiContext, sink: NotifySink): Promise<boolean> {
		if (loadOptions.explicitPath || process.env.PI_LOCAL_MODELS_CONFIG) return false;
		if (!ctx.cwd) return false;
		const projectPath = findProjectConfigPath(ctx.cwd);
		if (!projectPath) return false;

		const trusted = ctx.isProjectTrusted ? ctx.isProjectTrusted() : false;
		if (!trusted) {
			if (!untrustedProjectNotified.has(projectPath)) {
				untrustedProjectNotified.add(projectPath);
				sink.notify(
					`Ignoring project config ${projectPath} because this project is not trusted.`,
					"warning",
				);
			}
			return false;
		}

		if (config.configPath === projectPath) return false;

		try {
			const nextConfig = loadConfig({
				...loadOptions,
				cwd: ctx.cwd,
				trustProject: true,
			});
			config = nextConfig;
			manager = new LocalModelManager(config);
			if (!config.discovery.enabled && registeredDynamicProviders.size > 0) {
				discovered = [];
				registerDiscoveredProviders(pi, [], registeredDynamicProviders);
			}
			await manager.registerConfiguredProviders(pi, registeredConfiguredProviders);
			return true;
		} catch (err) {
			sink.notify(`Failed to load project config ${projectPath}: ${String(err)}`, "error");
			return false;
		}
	}

	// 2. Auto-select whichever local model is already loaded when starting a fresh session.
	pi.on("session_start", async (event: { reason?: string }, ctx: PiContext) => {
		const sink = makeSink(ctx);
		const configSwapped = await maybeLoadProjectConfig(ctx, sink);

		// Avoid redundant double-scan on initial startup right after extension load (saves 2x LAN latency),
		// while still rescanning on /new or whenever project config changed.
		const recentlyScannedAtLoad =
			!configSwapped &&
			event?.reason === "startup" &&
			discoveredAtLoadMs > 0 &&
			Date.now() - discoveredAtLoadMs < 5_000;

		if (
			config.discovery.enabled &&
			!recentlyScannedAtLoad &&
			(configSwapped || event?.reason === "startup" || event?.reason === "new")
		) {
			try {
				discovered = await scanLocalEndpoints(config.discovery, config.servers);
				if (config.discovery.registerProviders) {
					registerDiscoveredProviders(pi, discovered, registeredDynamicProviders);
				}
			} catch {
				// Keep previous discovery snapshot
			}
		}

		if (
			!setupHintShown &&
			event?.reason === "startup" &&
			config.servers.length === 0 &&
			config.discovery.enabled &&
			discovered.length === 0
		) {
			setupHintShown = true;
			sink.notify(
				`No local LLM server found on ports ${config.discovery.ports.join(", ")}. Please run /skill:setup-local-models or /local-models init if you want to do it yourself.`,
				"info",
			);
		}

		await autoselectLoadedModel(pi, manager, ctx, sink, {
			reason: event?.reason,
			discovered,
		});
	});

	// 3. Track user model selection (and optionally stop immediately if stopOnDeselect=true).
	pi.on(
		"model_select",
		async (event: { model?: ModelRef; previousModel?: ModelRef }, ctx: PiContext) => {
			const nextModel = event?.model ?? ctx?.model;
			await manager.handleModelDeselect(event?.previousModel, nextModel, makeSink(ctx));
		},
	);

	// 4. Before sending any prompt to the LLM, verify live server state, transition VRAM safely,
	//    and refresh live contextWindow if the server restarted with a different context size.
	pi.on("before_agent_start", async (_event: unknown, ctx: PiContext) => {
		const model = ctx?.model;
		if (!model?.provider) return;
		const sink = makeSink(ctx);
		await manager.ensureReady(model, sink);
		await syncLiveContextWindow(pi, manager, ctx, sink, discovered, registeredDynamicProviders);
	});

	// 5. On quit, cleanly stop only servers with stopOnExit=true that THIS process launched.
	pi.on("session_shutdown", async (event: { reason?: string }, ctx: PiContext) => {
		if (event?.reason && event.reason !== "quit") return;
		await manager.shutdownOwned(makeSink(ctx));
	});

	// 6. Slash command: /local-models [status|detect|scan|start|stop|init]
	registerLocalModelsCommand(pi, {
		getManager: () => manager,
		getDiscovered: () => discovered,
		setDiscovered: (eps) => {
			discovered = eps;
		},
		registeredDynamicProviders,
		makeSink,
	});

	return { getManager: () => manager };
}

export default async function piLocalModels(pi: PiExtensionAPI): Promise<void> {
	await createLocalModelsExtension(pi);
}

export {
	loadConfig,
	parseConfigObject,
	resolveConfigPath,
	findProjectConfigPath,
	expandPath,
} from "./config.ts";
export { FileLock, getSharedLock } from "./lock.ts";
export { LocalModelManager } from "./manager.ts";
export { probeServer, probeReady, normalizeServerRoot, toOpenAiBaseUrl } from "./probe.ts";
export {
	scanLocalEndpoints,
	registerDiscoveredProviders,
	parseLinuxArpTable,
	parseArpCommandOutput,
	parseTailscaleStatusJson,
	deduplicateEndpoints,
	formatHostForUrl,
} from "./discovery.ts";
export { syncLiveContextWindow } from "./context-sync.ts";
export { autoselectLoadedModel, hasExplicitCliModel, sessionHasConversation } from "./autoselect.ts";
export { createAdapter } from "./adapters/index.ts";
export type * from "./types.ts";
