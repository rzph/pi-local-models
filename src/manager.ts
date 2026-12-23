import { createAdapter } from "./adapters/index.ts";
import { buildProviderModels } from "./discovery.ts";
import type { ExecRunner } from "./exec.ts";
import { defaultExecRunner, errorDetail, sleep } from "./exec.ts";
import { FileLock, getSharedLock } from "./lock.ts";
import { probeServer } from "./probe.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	LocalModelsConfig,
	ModelRef,
	NotifySink,
	PiExtensionAPI,
	ServerConfig,
} from "./types.ts";

export interface ServerManagerDeps {
	runner?: ExecRunner;
	adapters?: Map<string, BackendAdapter>;
	lock?: FileLock;
	/** Provide an isolated ownership map for unit tests (defaults to process-scoped registry surviving /reload). */
	ownedRegistry?: Map<string, Set<string>>;
}

const OWNED_REGISTRY_SYMBOL = Symbol.for("pi-local-models.owned-servers");

function getProcessOwnedRegistry(): Map<string, Set<string>> {
	const g = globalThis as Record<symbol, Map<string, Set<string>> | undefined>;
	let map = g[OWNED_REGISTRY_SYMBOL];
	if (!map) {
		map = new Map();
		g[OWNED_REGISTRY_SYMBOL] = map;
	}
	return map;
}

/**
 * Unified local model server manager:
 *  - Always checks live server state (no stale per-process cache)
 *  - Serializes VRAM transitions across multiple Pi processes via FileLock
 *  - Enforces symmetric VRAM group exclusivity (stops/unloads conflicting servers + cooldown)
 *  - Tracks which servers THIS Pi process started (surviving /reload) for safe `stopOnExit` cleanup
 */
export class LocalModelManager {
	readonly config: LocalModelsConfig;
	private readonly adapters: Map<string, BackendAdapter>;
	private readonly lock: FileLock;
	private readonly startedByThisProcess: Map<string, Set<string>>;
	private desiredModel: ModelRef | undefined = undefined;

	constructor(config: LocalModelsConfig, deps: ServerManagerDeps = {}) {
		this.config = config;
		this.lock = deps.lock ?? getSharedLock(config.lockFile);
		this.startedByThisProcess = deps.ownedRegistry ?? getProcessOwnedRegistry();
		if (deps.adapters) {
			this.adapters = deps.adapters;
		} else {
			this.adapters = new Map();
			const runner = deps.runner ?? defaultExecRunner;
			for (const srv of config.servers) {
				this.adapters.set(srv.id, createAdapter(srv, config.stateDir, runner));
			}
		}
	}

	setDesiredModel(model: ModelRef | undefined): void {
		this.desiredModel = model ? { provider: model.provider, id: model.id } : undefined;
	}

	getDesiredModel(): ModelRef | undefined {
		return this.desiredModel;
	}

	getAdapter(serverId: string): BackendAdapter | undefined {
		return this.adapters.get(serverId);
	}

	getAllAdapters(): BackendAdapter[] {
		return Array.from(this.adapters.values());
	}

	/**
	 * Match a Pi model reference (`provider` + `id`) to its configured ServerConfig.
	 * Explicit `models` match takes precedence over wildcard provider match.
	 */
	findServerForModel(model: ModelRef | undefined): ServerConfig | undefined {
		if (!model?.provider) return undefined;
		let fallback: ServerConfig | undefined;
		for (const srv of this.config.servers) {
			if (srv.provider !== model.provider) continue;
			if (srv.models && srv.models.length > 0) {
				if (model.id && srv.models.includes(model.id)) return srv;
			} else if (!fallback) {
				fallback = srv;
			}
		}
		return fallback;
	}

	private recordStarted(serverId: string, modelId?: string): void {
		let set = this.startedByThisProcess.get(serverId);
		if (!set) {
			set = new Set();
			this.startedByThisProcess.set(serverId, set);
		}
		set.add(modelId ?? "*");
	}

	private clearStarted(serverId: string, modelId?: string): void {
		if (!modelId) {
			this.startedByThisProcess.delete(serverId);
			return;
		}
		const set = this.startedByThisProcess.get(serverId);
		if (!set) return;
		set.delete(modelId);
		if (set.size === 0) this.startedByThisProcess.delete(serverId);
	}

	private clearOtherStarted(serverId: string, keepModelId?: string): void {
		const set = this.startedByThisProcess.get(serverId);
		if (!set) return;
		for (const id of Array.from(set)) {
			if (!keepModelId || id !== keepModelId) {
				set.delete(id);
			}
		}
		if (set.size === 0) this.startedByThisProcess.delete(serverId);
	}

	/**
	 * Inspect live state across every configured server.
	 */
	async inspectAll(): Promise<LiveServerUnit[]> {
		const results = await Promise.all(
			this.config.servers.map(async (srv) => {
				const adapter = this.adapters.get(srv.id);
				if (!adapter) return [];
				try {
					return await adapter.inspect();
				} catch {
					return [
						{
							serverId: srv.id,
							provider: srv.provider,
							modelId: srv.models?.[0],
							state: "unknown" as const,
							endpoint: srv.baseUrl ?? srv.probeUrl,
						},
					];
				}
			}),
		);
		return results.flat();
	}

	private needsExclusiveEviction(target: ServerConfig, other: ServerConfig): boolean {
		if (!target.vramGroup || other.vramGroup !== target.vramGroup) return false;
		if (other.id === target.id) return false;
		// Symmetric exclusivity: if EITHER server declares exclusivity in the group, they cannot coexist.
		if (target.exclusive === false && other.exclusive === false) return false;
		if (other.adapter === "http" && (!other.unloadCommand || other.unloadCommand.length === 0)) {
			return false;
		}
		return true;
	}

	private async evictConflictingServers(
		target: ServerConfig,
		adapter: BackendAdapter,
		model: ModelRef | undefined,
		sink: NotifySink,
	): Promise<boolean> {
		let stoppedAny = false;

		// 1. Stop or unload conflicting servers in the same VRAM group.
		for (const other of this.config.servers) {
			if (!this.needsExclusiveEviction(target, other)) continue;
			const otherAdapter = this.adapters.get(other.id);
			if (!otherAdapter) continue;
			const released = otherAdapter.releaseVram
				? await otherAdapter.releaseVram(undefined, sink)
				: await otherAdapter.stop(undefined, sink);
			if (released) {
				stoppedAny = true;
				if (!other.unloadCommand || other.unloadCommand.length === 0) {
					this.clearStarted(other.id);
				}
			}
		}

		// 2. Stop sibling units inside the same multi-profile server (e.g. Strata 128K -> 256K).
		if (target.exclusive !== false) {
			const stoppedSibling = await adapter.stopOthers(model?.id, sink);
			if (stoppedSibling) {
				stoppedAny = true;
				this.clearOtherStarted(target.id, model?.id);
			}
		}

		return stoppedAny;
	}

	private hasConflictingVramSiblings(target: ServerConfig): boolean {
		return this.config.servers.some((other) => this.needsExclusiveEviction(target, other));
	}

	/**
	 * Ensure the backend serving `model` is live and ready.
	 * Fast-path: if no VRAM lock is active AND target is already `ready` (with no
	 * unmanaged-http VRAM eviction needed), returns immediately without acquiring the lock.
	 */
	async ensureReady(model: ModelRef | undefined, sink: NotifySink): Promise<void> {
		const target = this.findServerForModel(model);
		if (!target) return;
		const adapter = this.adapters.get(target.id);
		if (!adapter) return;

		this.setDesiredModel(model);

		// Fast path: only skip the lock when no transition is in progress AND target is already ready.
		if (!this.lock.isHeld()) {
			const initialState = await adapter.getState(model?.id);
			if (initialState === "ready") {
				return;
			}
			// Unmanaged http endpoint with NO conflicting VRAM siblings: just check reachability without locking.
			if (target.adapter === "http" && !this.hasConflictingVramSiblings(target)) {
				await adapter.start(model?.id, sink);
				return;
			}
		}

		try {
			await this.lock.withLock(
				async () => {
					if (!this.isStillDesired(model)) return;

					// Re-check inside lock: another Pi pane may have just finished starting it!
					let liveState = await adapter.getState(model?.id);
					if (liveState === "ready") return;

					// If target is already starting, wait for it; if it crashes to stopped, evict VRAM before retrying.
					if (liveState === "starting") {
						const res = await adapter.start(model?.id, sink, () => this.isStillDesired(model));
						if (res.startedByUs) this.recordStarted(target.id, model?.id);
						if (!this.isStillDesired(model)) return;
						liveState = await adapter.getState(model?.id);
						if (liveState === "ready") return;
					}

					// For unmanaged HTTP endpoints in a shared VRAM group (e.g. Ollama / LM Studio JIT):
					// only evict GPU siblings if the daemon is actually reachable so we don't kill a live
					// model for a dead remote endpoint.
					if (target.adapter === "http") {
						const httpAdapter = adapter as BackendAdapter & { isDaemonReachable?: () => Promise<boolean> };
						const reachable = httpAdapter.isDaemonReachable ? await httpAdapter.isDaemonReachable() : true;
						if (!reachable) {
							await adapter.start(model?.id, sink);
							return;
						}
					}

					const stoppedAny = await this.evictConflictingServers(target, adapter, model, sink);
					if (!this.isStillDesired(model)) return;

					if (stoppedAny) {
						const waitMs = target.cooldownMs ?? this.config.cooldownMs;
						if (waitMs > 0) {
							sink.setStatus(`⏳ Releasing VRAM (${Math.round(waitMs / 1000)}s)…`);
							await sleep(waitMs);
						}
					}

					if (!this.isStillDesired(model)) return;

					const { startedByUs } = await adapter.start(model?.id, sink, () => this.isStillDesired(model));
					if (startedByUs) {
						this.recordStarted(target.id, model?.id);
					}
				},
				{
					timeoutMs: this.config.lockTimeoutMs,
					staleMs: this.config.lockStaleMs,
					label: `${target.id}${model?.id ? `/${model.id}` : ""}`,
				},
			);
		} catch (err) {
			sink.notify(`Local model startup failed (${target.id}): ${errorDetail(err)}`, "error");
		} finally {
			sink.setStatus(undefined);
		}
	}

	/**
	 * Optional eager stop when leaving a model whose server has `stopOnDeselect: true`.
	 * Serialized through the VRAM lock so it never races with a subsequent `ensureReady`.
	 */
	async handleModelDeselect(
		previousModel: ModelRef | undefined,
		newModel: ModelRef | undefined,
		sink: NotifySink,
	): Promise<void> {
		this.setDesiredModel(newModel);
		if (!previousModel) return;
		const prevServer = this.findServerForModel(previousModel);
		if (!prevServer || !prevServer.stopOnDeselect) return;
		const newServer = this.findServerForModel(newModel);
		if (newServer && newServer.id === prevServer.id) {
			// Single-process servers (command/http) serve all their models without restarting.
			if (prevServer.adapter !== "strata-runtime" || newModel?.id === previousModel.id) {
				return;
			}
		}

		const adapter = this.adapters.get(prevServer.id);
		if (!adapter) return;

		try {
			await this.lock.withLock(
				async () => {
					// Re-check inside lock: user may have switched back to previousModel before we acquired the lock!
					if (this.desiredModel) {
						const curServer = this.findServerForModel(this.desiredModel);
						if (curServer?.id === prevServer.id) {
							if (prevServer.adapter !== "strata-runtime" || this.desiredModel.id === previousModel.id) {
								return;
							}
						}
					}
					const stopped = await adapter.stop(previousModel.id, sink);
					if (stopped) this.clearStarted(prevServer.id, previousModel.id);
				},
				{
					timeoutMs: prevServer.stopTimeoutMs ?? 60_000,
					staleMs: this.config.lockStaleMs,
					label: `deselect:${prevServer.id}`,
				},
			);
		} catch (err) {
			sink.notify(`Failed to stop deselected server (${prevServer.id}): ${errorDetail(err)}`, "error");
		} finally {
			sink.setStatus(undefined);
		}
	}

	/**
	 * Stop (or unload) a specific configured server (by id or provider) or all configured servers.
	 */
	async stopServers(
		targetIdOrAll: string | "all",
		sink: NotifySink,
	): Promise<{ stoppedIds: string[]; notFound?: boolean }> {
		const targets =
			targetIdOrAll === "all"
				? this.config.servers
				: this.config.servers.filter((s) => s.id === targetIdOrAll || s.provider === targetIdOrAll);

		if (targetIdOrAll !== "all" && targets.length === 0) {
			return { stoppedIds: [], notFound: true };
		}
		if (targets.length === 0) {
			return { stoppedIds: [] };
		}

		const stoppedIds: string[] = [];
		try {
			await this.lock.withLock(
				async () => {
					for (const srv of targets) {
						const adapter = this.adapters.get(srv.id);
						if (!adapter) continue;
						try {
							const stopped = await adapter.stop(undefined, sink);
							if (stopped) {
								this.clearStarted(srv.id);
								stoppedIds.push(srv.id);
							}
						} catch (err) {
							sink.notify(`Failed to stop ${srv.id}: ${errorDetail(err)}`, "error");
						}
					}
				},
				{
					timeoutMs: 120_000,
					staleMs: this.config.lockStaleMs,
					label: `stop:${targetIdOrAll}`,
				},
			);
		} catch (err) {
			sink.notify(`Could not stop server(s): ${errorDetail(err)}`, "error");
		} finally {
			sink.setStatus(undefined);
		}
		return { stoppedIds };
	}

	/**
	 * On Pi session shutdown: stop ONLY servers with `stopOnExit: true` that THIS Pi
	 * process started (externally started daemons are left untouched).
	 */
	async shutdownOwned(sink: NotifySink): Promise<void> {
		for (const [serverId, modelIds] of Array.from(this.startedByThisProcess.entries())) {
			const srv = this.config.servers.find((s) => s.id === serverId);
			if (!srv?.stopOnExit) continue;
			const adapter = this.adapters.get(serverId);
			if (!adapter) continue;
			try {
				await this.lock.withLock(
					async () => {
						for (const id of modelIds) {
							await adapter.stop(id === "*" ? undefined : id, sink);
						}
						this.startedByThisProcess.delete(serverId);
					},
					{
						timeoutMs: srv.stopTimeoutMs ?? 60_000,
						staleMs: this.config.lockStaleMs,
						label: `shutdown:${serverId}`,
					},
				);
			} catch {
				// Best-effort cleanup on exit
			}
		}
	}

	/**
	 * Register any configured servers that opted into `registerProvider: true` by
	 * probing their live endpoints for real context windows and capabilities.
	 */
	async registerConfiguredProviders(
		pi: PiExtensionAPI,
		trackedProviders?: Set<string>,
	): Promise<void> {
		if (!pi.registerProvider) return;
		const activeNow = new Set<string>();

		for (const srv of this.config.servers) {
			if (!srv.registerProvider || !srv.baseUrl) continue;
			try {
				const probe = await probeServer(srv.baseUrl, {
					timeoutMs: srv.probeTimeoutMs ?? 5_000,
					apiKey: srv.apiKey,
					defaultContextWindow: srv.defaultContextWindow,
					defaultMaxTokens: srv.defaultMaxTokens,
				});
				if (!probe.ok || probe.models.length === 0) continue;
				pi.registerProvider(srv.provider, {
					name: srv.id,
					baseUrl: probe.baseUrl,
					apiKey: srv.apiKey || "local",
					api: "openai-completions",
					models: buildProviderModels(probe),
				});
				activeNow.add(srv.provider);
				trackedProviders?.add(srv.provider);
			} catch {
				// Don't let one failing server block registration of remaining servers
			}
		}

		if (trackedProviders && pi.unregisterProvider) {
			for (const prev of Array.from(trackedProviders)) {
				if (!activeNow.has(prev)) {
					try {
						pi.unregisterProvider(prev);
					} catch {
						// ignore
					}
					trackedProviders.delete(prev);
				}
			}
		}
	}

	private isStillDesired(model: ModelRef | undefined): boolean {
		if (!this.desiredModel) return true;
		return this.desiredModel.provider === model?.provider && this.desiredModel.id === model?.id;
	}
}
