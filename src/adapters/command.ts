import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	defaultExecRunner,
	isProcessAlive,
	sleep,
	spawnDetached,
	terminateProcessGroup,
	type ExecRunner,
} from "../exec.ts";
import { probeReady, probeServer, toOpenAiBaseUrl } from "../probe.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	NotifySink,
	RuntimeState,
	ServerConfig,
} from "../types.ts";

function matchesStatusPattern(stdout: string, pattern: string): boolean {
	try {
		return new RegExp(pattern, "i").test(stdout);
	} catch {
		return stdout.toLowerCase().includes(pattern.toLowerCase());
	}
}

export class CommandAdapter implements BackendAdapter {
	readonly config: ServerConfig;
	private readonly stateDir: string;
	private readonly runner: ExecRunner;

	constructor(config: ServerConfig, stateDir: string, runner: ExecRunner = defaultExecRunner) {
		this.config = config;
		this.stateDir = stateDir;
		this.runner = runner;
	}

	private pidFilePath(): string {
		return this.config.pidFile ?? join(this.stateDir, `${this.config.id}.pid`);
	}

	private logFilePath(): string {
		return this.config.logFile ?? join(this.stateDir, `${this.config.id}.log`);
	}

	private readPid(): number | undefined {
		const path = this.pidFilePath();
		if (!existsSync(path)) return undefined;
		try {
			const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
			return Number.isInteger(pid) && pid > 0 ? pid : undefined;
		} catch {
			return undefined;
		}
	}

	private writePid(pid: number): void {
		const path = this.pidFilePath();
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${pid}\n`, "utf8");
	}

	private clearPid(): void {
		const path = this.pidFilePath();
		try {
			unlinkSync(path);
		} catch {
			// ignore
		}
	}

	private effectiveProbeUrl(): string | undefined {
		if (this.config.probeUrl) return this.config.probeUrl;
		if (this.config.baseUrl) return `${toOpenAiBaseUrl(this.config.baseUrl)}/models`;
		return undefined;
	}

	async getState(): Promise<RuntimeState> {
		// 1. Script-defined status command (most authoritative for custom launchers like dory-server.sh)
		if (this.config.commands?.status && this.config.commands.status.length > 0) {
			const [cmd, ...args] = this.config.commands.status;
			const res = await this.runner.exec(cmd, args, {
				timeoutMs: this.config.probeTimeoutMs ?? 5_000,
				cwd: this.config.commands.cwd,
				env: this.config.commands.env,
			});
			if (res.exitCode === 0) {
				if (this.config.statusRunningPattern) {
					return matchesStatusPattern(res.stdout, this.config.statusRunningPattern) ? "ready" : "stopped";
				}
				return "ready";
			}
			// Handle "starting/unhealthy" output when process exists but health isn't ready yet.
			if (/starting|unhealthy/i.test(res.stdout)) return "starting";
			return "stopped";
		}

		// 2. HTTP probe
		const probeUrl = this.effectiveProbeUrl();
		if (probeUrl) {
			const ready = await probeReady(probeUrl, {
				timeoutMs: this.config.probeTimeoutMs ?? 5_000,
				apiKey: this.config.apiKey,
			});
			if (ready) return "ready";
		}

		// 3. Managed PID check (process alive but probe not yet ready -> starting)
		const pid = this.readPid();
		if (pid && isProcessAlive(pid)) {
			return probeUrl ? "starting" : "ready";
		}
		if (pid) this.clearPid();
		return "stopped";
	}

	async inspect(): Promise<LiveServerUnit[]> {
		const state = await this.getState();
		const endpoint = this.config.baseUrl ?? this.config.probeUrl;
		let contextWindow: number | undefined;
		let discoveredModelId: string | undefined;

		if (state === "ready" && endpoint) {
			const probe = await probeServer(endpoint, {
				timeoutMs: this.config.probeTimeoutMs ?? 5_000,
				apiKey: this.config.apiKey,
				defaultContextWindow: this.config.defaultContextWindow,
				defaultMaxTokens: this.config.defaultMaxTokens,
			});
			contextWindow = probe.models[0]?.contextWindow;
			discoveredModelId = probe.activeModelId;
		}

		const modelId = this.config.models?.[0] ?? discoveredModelId;
		return [
			{
				serverId: this.config.id,
				provider: this.config.provider,
				modelId,
				state,
				endpoint,
				contextWindow,
			},
		];
	}

	async start(
		_modelId: string | undefined,
		sink: NotifySink,
		shouldContinue?: () => boolean,
	): Promise<{ startedByUs: boolean }> {
		const current = await this.getState();
		if (current === "ready") {
			return { startedByUs: false };
		}

		const startTimeoutMs = this.config.startTimeoutMs ?? 600_000;
		const startDeadline = Date.now() + startTimeoutMs;
		const probeUrl = this.effectiveProbeUrl();

		// If already starting externally, wait for readiness rather than spawning a duplicate.
		if (current === "starting") {
			sink.setStatus(`⏳ ${this.config.id} loading…`);
			sink.notify(`${this.config.id} is already starting — waiting…`, "info");
			while (Date.now() < startDeadline) {
				if (shouldContinue && !shouldContinue()) return { startedByUs: false };
				const st = await this.getState();
				if (st === "ready") {
					sink.notify(`${this.config.id} ready.`, "info");
					return { startedByUs: false };
				}
				if (st === "stopped") break;
				await sleep(1_500);
			}
			const afterWait = await this.getState();
			if (afterWait === "ready") {
				sink.notify(`${this.config.id} ready.`, "info");
				return { startedByUs: false };
			}
			if (shouldContinue && !shouldContinue()) return { startedByUs: false };
			if (afterWait === "starting") {
				throw new Error(
					`${this.config.id} stayed in starting state beyond ${Math.round(startTimeoutMs / 1000)}s`,
				);
			}
		}

		sink.setStatus(`⏳ Starting ${this.config.id}…`);
		sink.notify(`Starting ${this.config.id}…`, "info");

		// Mode A: Lifecycle script (`commands.start`)
		if (this.config.commands?.start) {
			const [cmd, ...args] = this.config.commands.start;
			const remainingMs = Math.max(1_000, startDeadline - Date.now());
			const res = await this.runner.exec(cmd, args, {
				timeoutMs: remainingMs,
				cwd: this.config.commands.cwd,
				env: this.config.commands.env,
			});
			if (res.exitCode !== 0) {
				const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
				throw new Error(`Failed to start ${this.config.id}: ${detail}`);
			}
			// Double-check probeUrl using the remaining startTimeoutMs budget (handles async launcher scripts).
			if (probeUrl) {
				let ready = false;
				while (Date.now() < startDeadline) {
					if (shouldContinue && !shouldContinue()) {
						await this.stop(undefined, sink).catch(() => {});
						return { startedByUs: false };
					}
					if (await probeReady(probeUrl, { timeoutMs: 2_000, apiKey: this.config.apiKey })) {
						ready = true;
						break;
					}
					await sleep(1_000);
				}
				if (!ready) {
					await this.stop(undefined, sink).catch(() => {});
					throw new Error(`${this.config.id} started, but ${probeUrl} did not become ready in time`);
				}
			}
			sink.notify(`${this.config.id} ready.`, "info");
			return { startedByUs: true };
		}

		// Mode B: Managed foreground daemon (`start: { command, args }`)
		if (this.config.start) {
			const { pid, exitPromise } = spawnDetached(
				this.config.start.command,
				this.config.start.args ?? [],
				{
					cwd: this.config.start.cwd,
					env: this.config.start.env,
					logFile: this.logFilePath(),
				},
			);
			if (!pid) {
				throw new Error(`Failed to spawn ${this.config.id}: no PID returned`);
			}
			this.writePid(pid);

			let exitedEarly: number | null | undefined;
			exitPromise.then((code) => {
				exitedEarly = code;
			});

			if (probeUrl) {
				while (Date.now() < startDeadline) {
					if (shouldContinue && !shouldContinue()) {
						await terminateProcessGroup(pid);
						this.clearPid();
						return { startedByUs: false };
					}
					if (exitedEarly !== undefined) {
						this.clearPid();
						throw new Error(
							`${this.config.id} exited early with code ${exitedEarly ?? "unknown"} (log: ${this.logFilePath()})`,
						);
					}
					if (await probeReady(probeUrl, { timeoutMs: 2_000, apiKey: this.config.apiKey })) {
						sink.notify(`${this.config.id} ready (pid ${pid}).`, "info");
						return { startedByUs: true };
					}
					await sleep(1_000);
				}
				await terminateProcessGroup(pid);
				this.clearPid();
				throw new Error(
					`${this.config.id} did not become ready at ${probeUrl} within ${Math.round(startTimeoutMs / 1000)}s (log: ${this.logFilePath()})`,
				);
			}

			// Without probeUrl, wait briefly to catch immediate launch failures (ENOENT, bad flags).
			await Promise.race([exitPromise, sleep(200)]);
			if (exitedEarly !== undefined) {
				this.clearPid();
				throw new Error(
					`${this.config.id} exited immediately with code ${exitedEarly ?? "unknown"} (log: ${this.logFilePath()})`,
				);
			}
			sink.notify(`${this.config.id} started (pid ${pid}).`, "info");
			return { startedByUs: true };
		}

		throw new Error(`Server "${this.config.id}" has neither commands.start nor start configured`);
	}

	async releaseVram(modelId: string | undefined, sink: NotifySink): Promise<boolean> {
		if (this.config.unloadCommand && this.config.unloadCommand.length > 0) {
			const state = await this.getState();
			if (state === "stopped") return false;
			const [cmd, ...args] = this.config.unloadCommand;
			sink.setStatus(`⏳ Unloading ${this.config.id}…`);
			sink.notify(`Unloading ${this.config.id} to free VRAM…`, "info");
			const res = await this.runner.exec(cmd, args, {
				timeoutMs: this.config.stopTimeoutMs ?? 60_000,
				cwd: this.config.unloadCwd ?? this.config.commands?.cwd ?? this.config.start?.cwd,
				env: this.config.unloadEnv ?? this.config.commands?.env ?? this.config.start?.env,
			});
			if (res.exitCode === 0) return true;
			const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
			sink.notify(`Unload command failed for ${this.config.id} (${detail}); falling back to stop.`, "warning");
		}
		return this.stop(modelId, sink);
	}

	async stop(_modelId: string | undefined, sink: NotifySink): Promise<boolean> {
		const state = await this.getState();
		const pid = this.readPid();
		const pidAlive = Boolean(pid && isProcessAlive(pid));

		if (state === "stopped" && !pidAlive) {
			this.clearPid();
			return false;
		}

		sink.setStatus(`⏳ Stopping ${this.config.id}…`);
		sink.notify(`Stopping ${this.config.id}…`, "info");

		if (this.config.commands?.stop && this.config.commands.stop.length > 0) {
			const [cmd, ...args] = this.config.commands.stop;
			const res = await this.runner.exec(cmd, args, {
				timeoutMs: this.config.stopTimeoutMs ?? 60_000,
				cwd: this.config.commands.cwd,
				env: this.config.commands.env,
			});
			if (res.exitCode !== 0) {
				const after = await this.getState();
				if (after !== "stopped") {
					const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
					throw new Error(`Failed to stop ${this.config.id}: ${detail}`);
				}
			}
			this.clearPid();
			return true;
		}

		if (pid) {
			const terminated = await terminateProcessGroup(pid, Math.min(this.config.stopTimeoutMs ?? 10_000, 10_000));
			if (!terminated) {
				throw new Error(`Failed to terminate ${this.config.id} (pid ${pid} is still alive)`);
			}
			this.clearPid();
			return true;
		}
		return false;
	}

	async stopOthers(): Promise<boolean> {
		return false;
	}
}
