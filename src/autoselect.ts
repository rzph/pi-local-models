import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DiscoveredEndpoint } from "./discovery.ts";
import type { LocalModelManager } from "./manager.ts";
import type {
	LiveServerUnit,
	ModelLike,
	NotifySink,
	PiContext,
	PiExtensionAPI,
} from "./types.ts";

const CONVERSATION_ENTRY_TYPES = new Set(["message", "compaction", "custom_message"]);

/**
 * Returns true if the CLI explicitly requested a model or provider (--model / --provider).
 */
export function hasExplicitCliModel(argv: string[] = process.argv): boolean {
	return argv.some(
		(arg) =>
			arg === "--model" ||
			arg === "--provider" ||
			arg.startsWith("--model=") ||
			arg.startsWith("--provider="),
	);
}

/**
 * True when the session already contains real conversation entries (not merely Pi's
 * initial `model_change` + `thinking_level_change` metadata entries appended before
 * `session_start`).
 */
export function sessionHasConversation(ctx: PiContext): boolean {
	try {
		const entries = ctx.sessionManager?.getEntries?.() ?? [];
		return entries.some((e) => typeof e?.type === "string" && CONVERSATION_ENTRY_TYPES.has(e.type));
	} catch {
		return false;
	}
}

export interface AutoselectCandidate {
	provider: string;
	id: string;
	state: "ready" | "starting";
	priority: number;
}

function logSwitch(logFile: string | undefined, from: string, to: string): void {
	if (!logFile) return;
	try {
		mkdirSync(dirname(logFile), { recursive: true });
		appendFileSync(logFile, `${new Date().toISOString()}  ${from} -> ${to}\n`);
	} catch {
		// Optional log; never fail startup
	}
}

function resolveCandidateModel(ctx: PiContext, unit: LiveServerUnit): ModelLike | undefined {
	if (unit.modelId) {
		const exact = ctx.modelRegistry?.find?.(unit.provider, unit.modelId);
		if (exact) return exact;
	}
	// Fallback for single-model providers whose Pi model ID differs from the server's alias
	// (e.g. `dory2.0-4b-q6_k` in models.json while llama-server uses `--alias dory`).
	const available = ctx.modelRegistry?.getAvailable?.() ?? ctx.modelRegistry?.getAll?.() ?? [];
	const sameProvider = available.filter((m) => m.provider === unit.provider && m.id);
	if (sameProvider.length === 1) return sameProvider[0];
	return undefined;
}

/**
 * Collect live loaded/starting candidate models ordered by readiness (`ready` before
 * `starting` when `preferReadyOverStarting` is enabled) and server priority.
 */
export async function collectLoadedCandidates(
	manager: LocalModelManager,
	ctx: PiContext,
	discovered: DiscoveredEndpoint[] = [],
): Promise<AutoselectCandidate[]> {
	const units = await manager.inspectAll();
	const priorityByServer = new Map<string, number>();
	manager.config.servers.forEach((srv, idx) => {
		priorityByServer.set(srv.id, srv.priority ?? idx);
	});

	const candidates: AutoselectCandidate[] = [];
	const seen = new Set<string>();

	for (const unit of units) {
		if (unit.state !== "ready" && unit.state !== "starting") continue;
		const resolved = resolveCandidateModel(ctx, unit);
		if (!resolved?.provider || !resolved.id) continue;
		const key = `${resolved.provider}/${resolved.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		candidates.push({
			provider: resolved.provider,
			id: resolved.id,
			state: unit.state,
			priority: priorityByServer.get(unit.serverId) ?? 1000,
		});
	}

	// Include auto-discovered unmanaged servers that actually have a loaded model in VRAM.
	for (let i = 0; i < discovered.length; i++) {
		const ep = discovered[i];
		const loadedModel = ep.probe.models.find((m) => m.loaded === true);
		const activeId = ep.probe.activeModelId ?? loadedModel?.id;
		if (!activeId) continue;
		const model = ctx.modelRegistry?.find?.(ep.providerName, activeId);
		if (!model?.provider || !model.id) continue;
		const key = `${model.provider}/${model.id}`;
		if (seen.has(key)) continue;
		seen.add(key);
		candidates.push({
			provider: model.provider,
			id: model.id,
			state: "ready",
			priority: 10_000 + i,
		});
	}

	const scopedSet =
		ctx.scopedModels && ctx.scopedModels.length > 0
			? new Set(
					ctx.scopedModels
						.map((s) => (s.model?.provider && s.model?.id ? `${s.model.provider}/${s.model.id}` : ""))
						.filter(Boolean),
				)
			: null;

	const filtered = scopedSet
		? candidates.filter((c) => scopedSet.has(`${c.provider}/${c.id}`))
		: candidates;

	const preferReady = manager.config.autoselect.preferReadyOverStarting;
	filtered.sort((a, b) => {
		if (preferReady && a.state !== b.state) {
			return a.state === "ready" ? -1 : 1;
		}
		return a.priority - b.priority;
	});

	return filtered;
}

export interface AutoselectOptions {
	force?: boolean;
	reason?: string;
	argv?: string[];
	discovered?: DiscoveredEndpoint[];
}

export interface AutoselectResult {
	switched: boolean;
	alreadySelected?: boolean;
	selected?: { provider: string; id: string; state: "ready" | "starting" };
	reasonSkipped?: string;
}

/**
 * Detect the local model currently loaded (or loading) in VRAM and switch the Pi
 * session to it if safe to do so.
 */
export async function autoselectLoadedModel(
	pi: PiExtensionAPI,
	manager: LocalModelManager,
	ctx: PiContext,
	sink: NotifySink,
	options: AutoselectOptions = {},
): Promise<AutoselectResult> {
	const cfg = manager.config.autoselect;
	if (!options.force) {
		if (!cfg.enabled) return { switched: false, reasonSkipped: "disabled" };
		if (options.reason && !cfg.onReasons.includes(options.reason)) {
			return { switched: false, reasonSkipped: `reason:${options.reason}` };
		}
		if (hasExplicitCliModel(options.argv)) {
			return { switched: false, reasonSkipped: "explicit-cli-model" };
		}
		if (sessionHasConversation(ctx)) {
			return { switched: false, reasonSkipped: "existing-conversation" };
		}
	}

	const candidates = await collectLoadedCandidates(manager, ctx, options.discovered);
	if (candidates.length === 0) {
		return { switched: false, reasonSkipped: "none-loaded" };
	}

	const current = ctx.model;
	if (
		current?.provider &&
		current.id &&
		candidates.some((c) => c.provider === current.provider && c.id === current.id)
	) {
		const matched = candidates.find((c) => c.provider === current.provider && c.id === current.id)!;
		manager.setDesiredModel({ provider: matched.provider, id: matched.id });
		return { switched: false, alreadySelected: true, selected: matched };
	}

	const pick = candidates[0];
	const model = ctx.modelRegistry?.find?.(pick.provider, pick.id);
	if (!model) {
		return { switched: false, reasonSkipped: "model-not-in-registry" };
	}

	if (!pi.setModel) {
		return { switched: false, reasonSkipped: "setModel-unavailable" };
	}

	try {
		const ok = await pi.setModel(model);
		if (ok === false) {
			return { switched: false, reasonSkipped: "setModel-returned-false" };
		}
	} catch {
		return { switched: false, reasonSkipped: "setModel-threw" };
	}

	manager.setDesiredModel({ provider: pick.provider, id: pick.id });
	const from =
		current?.provider && current.id ? `${current.provider}/${current.id}` : "(defaultModel)";
	const stateSuffix = pick.state === "starting" ? " (starting)" : "";
	sink.notify(`Selected loaded model: ${pick.provider}/${pick.id}${stateSuffix}`, "info");
	logSwitch(cfg.logFile, from, `${pick.provider}/${pick.id}`);

	return { switched: true, selected: pick };
}
