import { defaultExecRunner, sleep, type ExecResult, type ExecRunner } from "../exec.ts";
import { probeServer } from "../probe.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	NotifySink,
	RuntimeState,
	ServerConfig,
} from "../types.ts";

const READY_STATES = new Set(["ready", "running"]);

export class StrataAdapter implements BackendAdapter {
	readonly config: ServerConfig;
	private readonly runner: ExecRunner;

	constructor(config: ServerConfig, runner: ExecRunner = defaultExecRunner) {
		this.config = config;
		this.runner = runner;
	}

	private bin(): string {
		return this.config.strataBin || process.env.STRATA_BIN || "strata";
	}

	async listProfiles(): Promise<string[]> {
		const res = await this.runner.exec(this.bin(), ["profile", "list"], {
			timeoutMs: this.config.probeTimeoutMs ?? 5_000,
		});
		if (res.exitCode !== 0) return [];
		return res.stdout
			.split("\n")
			.map((line) => line.trim().split(/\s+/)[0])
			.filter((name): name is string => Boolean(name));
	}

	private async scopedProfiles(): Promise<string[]> {
		const profiles = await this.listProfiles();
		if (this.config.models && this.config.models.length > 0) {
			return profiles.filter((p) => this.config.models!.includes(p));
		}
		return profiles;
	}

	async getProfileRawStatus(profile: string): Promise<{ state: RuntimeState; apiUrl?: string; phase?: string }> {
		const res = await this.runner.exec(
			this.bin(),
			["runtime", "status", "--profile", profile, "--json"],
			{ timeoutMs: this.config.probeTimeoutMs ?? 5_000 },
		);
		if (res.exitCode !== 0 || !res.stdout.trim()) {
			return { state: "stopped" };
		}
		try {
			const parsed = JSON.parse(res.stdout.trim());
			const rawState = typeof parsed?.state === "string" ? parsed.state : "";
			const apiUrl = typeof parsed?.api_url === "string" ? parsed.api_url : undefined;
			const phase = typeof parsed?.phase === "string" ? parsed.phase : undefined;
			if (READY_STATES.has(rawState)) return { state: "ready", apiUrl, phase };
			if (rawState === "starting") return { state: "starting", apiUrl, phase };
			return { state: "stopped", apiUrl, phase };
		} catch {
			return { state: "unknown" };
		}
	}

	async inspect(): Promise<LiveServerUnit[]> {
		const scoped = await this.scopedProfiles();

		const statuses = await Promise.all(
			scoped.map(async (profile) => ({
				profile,
				status: await this.getProfileRawStatus(profile),
			})),
		);

		const units: LiveServerUnit[] = [];
		for (const { profile, status } of statuses) {
			let contextWindow: number | undefined;
			const endpoint = status.apiUrl ?? this.config.baseUrl;
			if (status.state === "ready" && endpoint) {
				const probe = await probeServer(endpoint, { timeoutMs: 1_200, apiKey: this.config.apiKey });
				contextWindow = probe.models[0]?.contextWindow;
			}
			units.push({
				serverId: this.config.id,
				provider: this.config.provider,
				modelId: profile,
				state: status.state,
				endpoint,
				contextWindow,
				detail: status.phase,
			});
		}
		return units;
	}

	async getState(modelId?: string): Promise<RuntimeState> {
		if (modelId) {
			return (await this.getProfileRawStatus(modelId)).state;
		}
		const units = await this.inspect();
		if (units.some((u) => u.state === "ready")) return "ready";
		if (units.some((u) => u.state === "starting")) return "starting";
		return "stopped";
	}

	private async waitUntilReady(
		profile: string,
		timeoutMs: number,
		shouldContinue?: () => boolean,
	): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (shouldContinue && !shouldContinue()) return false;
			const { state } = await this.getProfileRawStatus(profile);
			if (state === "ready") return true;
			if (state !== "starting") return false;
			await sleep(2_000);
		}
		return false;
	}

	async start(
		modelId: string | undefined,
		sink: NotifySink,
		shouldContinue?: () => boolean,
	): Promise<{ startedByUs: boolean }> {
		const profile = modelId ?? this.config.models?.[0];
		if (!profile) {
			throw new Error(`Strata server "${this.config.id}" requires a profile/modelId to start`);
		}

		const current = await this.getProfileRawStatus(profile);
		if (current.state === "ready") {
			return { startedByUs: false };
		}

		const startTimeoutMs = this.config.startTimeoutMs ?? 600_000;
		if (current.state === "starting") {
			sink.setStatus(`⏳ Strata (${profile}) loading…`);
			sink.notify(`Strata (${profile}) is already loading — waiting…`, "info");
			const ok = await this.waitUntilReady(profile, startTimeoutMs, shouldContinue);
			if (!ok) {
				if (shouldContinue && !shouldContinue()) return { startedByUs: false };
				throw new Error(`Strata (${profile}) did not become ready within ${Math.round(startTimeoutMs / 1000)}s`);
			}
			sink.notify(`Strata ready (${profile}).`, "info");
			return { startedByUs: false };
		}

		const profiles = await this.listProfiles();
		const hasProfile = profiles.includes(profile);
		const fallbackArgs = this.config.launchFallbacks?.[profile];

		sink.setStatus(`⏳ Starting Strata (${profile})…`);
		sink.notify(`Starting Strata (${profile})…`, "info");

		let res: ExecResult;
		if (hasProfile) {
			const waitSecs = String(this.config.strataStartWaitSeconds ?? 540);
			res = await this.runner.exec(
				this.bin(),
				["runtime", "start", "--profile", profile, "--wait", waitSecs, "--quiet"],
				{ timeoutMs: startTimeoutMs },
			);
		} else if (fallbackArgs && fallbackArgs.length > 0) {
			res = await this.runner.exec(this.bin(), fallbackArgs, {
				timeoutMs: Math.max(startTimeoutMs, 900_000),
			});
		} else {
			throw new Error(`Unknown Strata profile "${profile}" and no launchFallbacks entry configured`);
		}

		if (res.exitCode !== 0) {
			const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
			if (detail.includes("already has a live managed runtime")) {
				const recheck = await this.getProfileRawStatus(profile);
				if (recheck.state === "ready") return { startedByUs: false };
				if (recheck.state === "starting") {
					const ok = await this.waitUntilReady(profile, startTimeoutMs, shouldContinue);
					if (ok) return { startedByUs: false };
					if (shouldContinue && !shouldContinue()) return { startedByUs: false };
				}
			}
			throw new Error(`Failed to start Strata (${profile}): ${detail}`);
		}

		sink.notify(`Strata ready (${profile}).`, "info");
		return { startedByUs: true };
	}

	private async stopProfiles(targets: string[], sink: NotifySink): Promise<boolean> {
		const waitSecs = String(this.config.strataStopWaitSeconds ?? 45);
		const stopTimeoutMs = this.config.stopTimeoutMs ?? 60_000;
		let stoppedAny = false;

		for (const profile of targets) {
			const { state } = await this.getProfileRawStatus(profile);
			if (state === "ready" || state === "starting") {
				sink.setStatus(`⏳ Stopping Strata (${profile})…`);
				sink.notify(`Stopping Strata (${profile})…`, "info");
				const res = await this.runner.exec(
					this.bin(),
					["runtime", "stop", "--profile", profile, "--quiet", "--wait", waitSecs],
					{ timeoutMs: stopTimeoutMs },
				);
				if (res.exitCode !== 0) {
					const after = await this.getProfileRawStatus(profile);
					if (after.state === "ready" || after.state === "starting") {
						const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
						throw new Error(`Failed to stop Strata (${profile}): ${detail}`);
					}
				}
				stoppedAny = true;
			}
		}
		return stoppedAny;
	}

	async stop(modelId: string | undefined, sink: NotifySink): Promise<boolean> {
		const targets = modelId ? [modelId] : await this.scopedProfiles();
		return this.stopProfiles(targets, sink);
	}

	async stopOthers(exceptModelId: string | undefined, sink: NotifySink): Promise<boolean> {
		const profiles = await this.scopedProfiles();
		const targets = exceptModelId ? profiles.filter((p) => p !== exceptModelId) : profiles;
		return this.stopProfiles(targets, sink);
	}
}
