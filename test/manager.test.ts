import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfigObject } from "../src/config.ts";
import { LocalModelManager } from "../src/manager.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	NotifySink,
	RuntimeState,
	ServerConfig,
} from "../src/types.ts";

class FakeAdapter implements BackendAdapter {
	readonly config: ServerConfig;
	readonly units: Map<string, RuntimeState>;
	readonly log: string[];

	constructor(config: ServerConfig, initial: Record<string, RuntimeState>, log: string[]) {
		this.config = config;
		this.units = new Map(Object.entries(initial));
		this.log = log;
	}

	async inspect(): Promise<LiveServerUnit[]> {
		return Array.from(this.units.entries()).map(([modelId, state]) => ({
			serverId: this.config.id,
			provider: this.config.provider,
			modelId,
			state,
		}));
	}

	async getState(modelId?: string): Promise<RuntimeState> {
		if (modelId && this.units.has(modelId)) return this.units.get(modelId)!;
		for (const st of this.units.values()) {
			if (st === "ready") return "ready";
		}
		for (const st of this.units.values()) {
			if (st === "starting") return "starting";
		}
		return "stopped";
	}

	async start(modelId: string | undefined): Promise<{ startedByUs: boolean }> {
		const key = modelId ?? Array.from(this.units.keys())[0];
		if (this.units.get(key) === "ready") return { startedByUs: false };
		this.log.push(`start:${this.config.id}/${key}`);
		this.units.set(key, "ready");
		return { startedByUs: true };
	}

	async stop(modelId: string | undefined): Promise<boolean> {
		let stopped = false;
		for (const [k, st] of this.units.entries()) {
			if (modelId && k !== modelId) continue;
			if (st === "ready" || st === "starting") {
				this.log.push(`stop:${this.config.id}/${k}`);
				this.units.set(k, "stopped");
				stopped = true;
			}
		}
		return stopped;
	}

	async stopOthers(exceptModelId: string | undefined): Promise<boolean> {
		let stopped = false;
		for (const [k, st] of this.units.entries()) {
			if (exceptModelId && k === exceptModelId) continue;
			if (st === "ready" || st === "starting") {
				this.log.push(`stopOther:${this.config.id}/${k}`);
				this.units.set(k, "stopped");
				stopped = true;
			}
		}
		return stopped;
	}
}

const sink: NotifySink = { notify: () => {}, setStatus: () => {} };

describe("LocalModelManager", () => {
	it("enforces VRAM group exclusivity and revalidates live state after external stops", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-mgr-"));
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					cooldownMs: 0,
					servers: [
						{ id: "strata", provider: "strata", adapter: "strata-runtime", vramGroup: "gpu0", exclusive: true, stopOnExit: false },
						{ id: "dory", provider: "dory", adapter: "command", vramGroup: "gpu0", exclusive: true, stopOnExit: true, commands: { start: ["true"] } },
						{ id: "remote", provider: "remote", adapter: "http", vramGroup: "gpu0", baseUrl: "http://127.0.0.1:9999" },
					],
				},
				{ agentDir: dir, home: dir },
			);

			const log: string[] = [];
			const strata = new FakeAdapter(cfg.servers[0], { "128k": "ready", "256k": "stopped" }, log);
			const dory = new FakeAdapter(cfg.servers[1], { "dory-4b": "stopped" }, log);
			const remote = new FakeAdapter(cfg.servers[2], { "r1": "stopped" }, log);
			const manager = new LocalModelManager(cfg, {
				ownedRegistry: new Map(),
				adapters: new Map<string, BackendAdapter>([
					["strata", strata],
					["dory", dory],
					["remote", remote],
				]),
			});

			// 1. Switch from strata/128k -> dory/dory-4b stops strata first, then starts dory.
			await manager.ensureReady({ provider: "dory", id: "dory-4b" }, sink);
			assert.deepEqual(log, ["stop:strata/128k", "start:dory/dory-4b"]);

			// 2. External terminal stops dory! Manager must NOT rely on stale local boolean:
			// next ensureReady must see live state == stopped and restart dory.
			dory.units.set("dory-4b", "stopped");
			log.length = 0;
			await manager.ensureReady({ provider: "dory", id: "dory-4b" }, sink);
			assert.deepEqual(log, ["start:dory/dory-4b"]);

			// 3. Unmanaged http adapter WITHOUT exclusive siblings / unreachable must NOT kill dory.
			log.length = 0;
			(remote as any).isDaemonReachable = async () => false;
			await manager.ensureReady({ provider: "remote", id: "r1" }, sink);
			assert.deepEqual(log, ["start:remote/r1"]);
			assert.equal(dory.units.get("dory-4b"), "ready");

			// 4. Switch to strata/256k stops dory and starts strata/256k.
			log.length = 0;
			await manager.ensureReady({ provider: "strata", id: "256k" }, sink);
			assert.deepEqual(log, ["stop:dory/dory-4b", "start:strata/256k"]);

			// 5. Switch strata/256k -> strata/128k stops sibling 256k first.
			log.length = 0;
			await manager.ensureReady({ provider: "strata", id: "128k" }, sink);
			assert.deepEqual(log, ["stopOther:strata/256k", "start:strata/128k"]);

			// 6. shutdownOwned does NOT stop strata (stopOnExit: false).
			log.length = 0;
			await manager.shutdownOwned(sink);
			assert.deepEqual(log, []);

			// 7. Start dory (stopOnExit: true), then shutdownOwned DOES stop dory!
			await manager.ensureReady({ provider: "dory", id: "dory-4b" }, sink);
			log.length = 0;
			await manager.shutdownOwned(sink);
			assert.deepEqual(log, ["stop:dory/dory-4b"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
