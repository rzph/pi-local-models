import {
	buildProviderModels,
	registerDiscoveredProviders,
	type DiscoveredEndpoint,
} from "./discovery.ts";
import type { LocalModelManager } from "./manager.ts";
import { probeServer } from "./probe.ts";
import type {
	NotifySink,
	PiContext,
	PiExtensionAPI,
} from "./types.ts";

export interface ContextSyncResult {
	updated: boolean;
	previousContextWindow?: number;
	liveContextWindow?: number;
}

/**
 * Re-probe the active local server's live `contextWindow` before an agent turn.
 * If the server was restarted with a different `--ctx-size` (or a different Strata
 * context preset), updates `ctx.model.contextWindow` (clamping `maxTokens` if needed)
 * and refreshes dynamic providers so Pi's context gauge and compaction stay accurate.
 */
export async function syncLiveContextWindow(
	pi: PiExtensionAPI,
	manager: LocalModelManager,
	ctx: PiContext,
	sink: NotifySink,
	discovered: DiscoveredEndpoint[],
	registeredDynamicProviders: Set<string>,
): Promise<ContextSyncResult> {
	const activeModel = ctx.model as
		| { provider?: string; id?: string; contextWindow?: number; maxTokens?: number }
		| undefined;
	if (!activeModel?.provider || !activeModel.id) return { updated: false };

	const srv = manager.findServerForModel(activeModel);
	const discoveredEp = !srv ? discovered.find((ep) => ep.providerName === activeModel.provider) : undefined;
	if (!srv && !discoveredEp) {
		// Not a configured or discovered local model (e.g. cloud provider) -> no network call.
		return { updated: false };
	}

	const enabled = srv?.syncContextWindow ?? manager.config.syncContextWindow;
	if (!enabled) return { updated: false };

	const probeTargetUrl = srv ? (srv.baseUrl ?? srv.probeUrl) : discoveredEp?.probe.baseUrl;
	if (!probeTargetUrl) return { updated: false };

	const probe = await probeServer(probeTargetUrl, {
		timeoutMs: srv?.probeTimeoutMs ?? manager.config.discovery.timeoutMs ?? 2_000,
		apiKey: srv?.apiKey,
		defaultContextWindow: srv?.defaultContextWindow,
		defaultMaxTokens: srv?.defaultMaxTokens,
	});
	if (!probe.ok || probe.models.length === 0) return { updated: false };

	// Match exact ID first; for single-model servers (Strata profiles or llama-server aliases),
	// fall back to the sole loaded model exposed by the server.
	const matched =
		probe.models.find((m) => m.id === activeModel.id) ??
		(probe.models.length === 1 ? probe.models[0] : undefined);
	if (!matched || !matched.contextWindow) return { updated: false };

	const previousCtx = activeModel.contextWindow;
	const liveCtx = matched.contextWindow;
	if (previousCtx === liveCtx) {
		return { updated: false, previousContextWindow: previousCtx, liveContextWindow: liveCtx };
	}

	// Update live session model object so Pi's context usage bar & compaction immediately reflect reality.
	activeModel.contextWindow = liveCtx;
	if (typeof activeModel.maxTokens === "number" && activeModel.maxTokens > liveCtx) {
		activeModel.maxTokens = liveCtx;
	}

	// Also refresh dynamic provider registration if this provider is dynamically managed by us.
	if (discoveredEp) {
		discoveredEp.probe = probe;
		if (manager.config.discovery.registerProviders) {
			registerDiscoveredProviders(pi, discovered, registeredDynamicProviders);
		}
	} else if (srv?.registerProvider && pi.registerProvider) {
		try {
			pi.registerProvider(srv.provider, {
				name: srv.id,
				baseUrl: probe.baseUrl,
				apiKey: srv.apiKey || "local",
				api: "openai-completions",
				models: buildProviderModels(probe),
			});
		} catch {
			// Keep in-place update even if re-registration fails
		}
	}

	const prevLabel = previousCtx ? `${previousCtx}` : "unknown";
	sink.notify(
		`Context window updated for ${activeModel.provider}/${activeModel.id}: ${prevLabel} → ${liveCtx}`,
		"info",
	);
	return { updated: true, previousContextWindow: previousCtx, liveContextWindow: liveCtx };
}
