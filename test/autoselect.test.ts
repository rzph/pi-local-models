import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoselectLoadedModel } from "../src/autoselect.ts";
import { parseConfigObject } from "../src/config.ts";
import { LocalModelManager } from "../src/manager.ts";
import type {
	BackendAdapter,
	LiveServerUnit,
	ModelLike,
	NotifySink,
	PiContext,
	PiExtensionAPI,
	RuntimeState,
	ServerConfig,
} from "../src/types.ts";

function stubAdapter(config: ServerConfig, units: LiveServerUnit[]): BackendAdapter {
	return {
		config,
		async inspect() {
			return units;
		},
		async getState(): Promise<RuntimeState> {
			return units[0]?.state ?? "stopped";
		},
		async start() {
			return { startedByUs: false };
		},
		async stop() {
			return false;
		},
		async stopOthers() {
			return false;
		},
	};
}

const sink: NotifySink = { notify: () => {}, setStatus: () => {} };

describe("autoselectLoadedModel", () => {
	it("selects loaded model even when Pi already wrote initial model_change + thinking_level_change entries", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-auto-"));
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [
						{ id: "strata", provider: "strata", adapter: "strata-runtime" },
						{ id: "dory", provider: "dory", adapter: "command", commands: { start: ["true"] } },
					],
				},
				{ agentDir: dir, home: dir },
			);

			const manager = new LocalModelManager(cfg, {
				adapters: new Map([
					[
						"strata",
						stubAdapter(cfg.servers[0], [
							{ serverId: "strata", provider: "strata", modelId: "128k", state: "stopped" },
							{ serverId: "strata", provider: "strata", modelId: "256k", state: "starting" },
						]),
					],
					[
						"dory",
						stubAdapter(cfg.servers[1], [
							{ serverId: "dory", provider: "dory", modelId: "dory", state: "ready" },
						]),
					],
				]),
			});

			let picked: ModelLike | undefined;
			const pi: PiExtensionAPI = {
				on: () => {},
				setModel: async (m) => {
					picked = m;
					return true;
				},
			};

			const models: ModelLike[] = [
				{ provider: "strata", id: "128k" },
				{ provider: "strata", id: "256k" },
				{ provider: "dory", id: "dory2.0-4b-q6_k" },
			];

			const makeCtx = (entries: Array<{ type: string }>): PiContext => ({
				model: { provider: "strata", id: "128k" },
				modelRegistry: {
					find: (p, id) => models.find((m) => m.provider === p && m.id === id),
					getAvailable: () => models,
				},
				sessionManager: { getEntries: () => entries },
			});

			// 1. Fresh startup with Pi's 2 initial metadata entries -> prefers `ready` dory (resolving alias fallback!) over `starting` strata/256k.
			const res1 = await autoselectLoadedModel(
				pi,
				manager,
				makeCtx([{ type: "model_change" }, { type: "thinking_level_change" }]),
				sink,
				{ reason: "startup", argv: ["node", "pi"] },
			);
			assert.equal(res1.switched, true);
			assert.deepEqual(picked, { provider: "dory", id: "dory2.0-4b-q6_k" });

			// 2. Existing conversation (has a `message` entry) -> never overrides.
			picked = undefined;
			const res2 = await autoselectLoadedModel(
				pi,
				manager,
				makeCtx([{ type: "model_change" }, { type: "message" }]),
				sink,
				{ reason: "startup", argv: ["node", "pi"] },
			);
			assert.equal(res2.switched, false);
			assert.equal(res2.reasonSkipped, "existing-conversation");
			assert.equal(picked, undefined);

			// 3. Explicit --model CLI flag -> never overrides.
			const res3 = await autoselectLoadedModel(
				pi,
				manager,
				makeCtx([{ type: "model_change" }]),
				sink,
				{ reason: "startup", argv: ["node", "pi", "--model", "strata/128k"] },
			);
			assert.equal(res3.switched, false);
			assert.equal(res3.reasonSkipped, "explicit-cli-model");

			// 4. reason === "resume" -> never overrides.
			const res4 = await autoselectLoadedModel(
				pi,
				manager,
				makeCtx([{ type: "model_change" }]),
				sink,
				{ reason: "resume", argv: ["node", "pi"] },
			);
			assert.equal(res4.switched, false);
			assert.equal(res4.reasonSkipped, "reason:resume");

			// 5. reason === "new" -> triggers autoselect cleanly.
			const res5 = await autoselectLoadedModel(
				pi,
				manager,
				makeCtx([{ type: "model_change" }]),
				sink,
				{ reason: "new", argv: ["node", "pi"] },
			);
			assert.equal(res5.switched, true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
