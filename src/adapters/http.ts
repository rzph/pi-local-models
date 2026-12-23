import { defaultExecRunner, type ExecRunner } from "../exec.ts";
import { probeReady, probeServer } from "../probe.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	NotifySink,
	RuntimeState,
	ServerConfig,
} from "../types.ts";

/**
 * Unmanaged HTTP endpoint adapter (already-running local, systemd, LAN, or Tailscale server).
 * Probes live state and metadata, never starts or kills the daemon itself.
 * If `unloadCommand` is configured, it can unload the active model from VRAM to make
 * room for another exclusive server in the same `vramGroup`.
 */
export class HttpAdapter implements BackendAdapter {
	readonly config: ServerConfig;
	private readonly runner: ExecRunner;

	constructor(config: ServerConfig, runner: ExecRunner = defaultExecRunner) {
		this.config = config;
		this.runner = runner;
	}

	private url(): string {
		return this.config.baseUrl ?? this.config.probeUrl ?? "";
	}

	async isDaemonReachable(): Promise<boolean> {
		if (this.config.probeUrl) {
			const ready = await probeReady(this.config.probeUrl, {
				timeoutMs: this.config.probeTimeoutMs ?? 5_000,
				apiKey: this.config.apiKey,
			});
			if (ready) return true;
		}
		const probe = await probeServer(this.url(), {
			timeoutMs: this.config.probeTimeoutMs ?? 5_000,
			apiKey: this.config.apiKey,
		});
		return probe.ok;
	}

	async getState(modelId?: string): Promise<RuntimeState> {
		const probe = await probeServer(this.url(), {
			timeoutMs: this.config.probeTimeoutMs ?? 5_000,
			apiKey: this.config.apiKey,
		});
		if (probe.ok) {
			if (probe.models.length > 0) {
				if (modelId) {
					const matched = probe.models.find((m) => m.id === modelId);
					if (matched) return matched.loaded === false ? "stopped" : "ready";
				}
				return probe.models.some((m) => m.loaded !== false) ? "ready" : "stopped";
			}
			return "ready";
		}

		// Fallback to explicit probeUrl if server only implements a custom health endpoint.
		if (this.config.probeUrl) {
			const ok = await probeReady(this.config.probeUrl, {
				timeoutMs: this.config.probeTimeoutMs ?? 5_000,
				apiKey: this.config.apiKey,
			});
			return ok ? "ready" : "stopped";
		}
		return "stopped";
	}

	async inspect(): Promise<LiveServerUnit[]> {
		const probe = await probeServer(this.url(), {
			timeoutMs: this.config.probeTimeoutMs ?? 5_000,
			apiKey: this.config.apiKey,
			defaultContextWindow: this.config.defaultContextWindow,
			defaultMaxTokens: this.config.defaultMaxTokens,
		});
		if (!probe.ok) {
			return [
				{
					serverId: this.config.id,
					provider: this.config.provider,
					modelId: this.config.models?.[0],
					state: "stopped",
					endpoint: probe.baseUrl,
				},
			];
		}

		if (probe.models.length === 0) {
			return [
				{
					serverId: this.config.id,
					provider: this.config.provider,
					modelId: this.config.models?.[0],
					state: "ready",
					endpoint: probe.baseUrl,
					detail: probe.backend,
				},
			];
		}

		return probe.models.map((m) => ({
			serverId: this.config.id,
			provider: this.config.provider,
			modelId: m.id,
			state: m.loaded === false ? "stopped" : "ready",
			endpoint: probe.baseUrl,
			contextWindow: m.contextWindow,
			detail: probe.backend,
		}));
	}

	async start(_modelId: string | undefined, sink: NotifySink): Promise<{ startedByUs: boolean }> {
		const reachable = await this.isDaemonReachable();
		if (!reachable) {
			sink.notify(
				`Unmanaged endpoint "${this.config.id}" (${this.url()}) is not reachable.`,
				"warning",
			);
		}
		return { startedByUs: false };
	}

	async releaseVram(_modelId: string | undefined, sink: NotifySink): Promise<boolean> {
		if (!this.config.unloadCommand || this.config.unloadCommand.length === 0) {
			return false;
		}
		const state = await this.getState();
		if (state === "stopped") return false;

		const [cmd, ...args] = this.config.unloadCommand;
		sink.setStatus(`⏳ Unloading ${this.config.id}…`);
		sink.notify(`Unloading ${this.config.id} to free VRAM…`, "info");
		const res = await this.runner.exec(cmd, args, {
			timeoutMs: this.config.stopTimeoutMs ?? 60_000,
			cwd: this.config.unloadCwd,
			env: this.config.unloadEnv,
		});
		if (res.exitCode !== 0) {
			const after = await this.getState();
			if (after !== "stopped") {
				const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
				throw new Error(`Unload command failed for ${this.config.id}: ${detail}`);
			}
		}
		return true;
	}

	async stop(modelId: string | undefined, sink: NotifySink): Promise<boolean> {
		return this.releaseVram(modelId, sink);
	}

	async stopOthers(): Promise<boolean> {
		return false;
	}
}
