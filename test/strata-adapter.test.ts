import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { StrataAdapter } from "../src/adapters/strata.ts";
import type { ExecRunner } from "../src/exec.ts";
import type { NotifySink, ServerConfig } from "../src/types.ts";

const silentSink: NotifySink = {
	notify: () => {},
	setStatus: () => {},
};

function makeRunner(states: Record<string, string>, calls: string[][]): ExecRunner {
	return {
		async exec(_cmd, args) {
			calls.push(args);
			if (args[0] === "profile" && args[1] === "list") {
				return {
					stdout: Object.keys(states)
						.map((p) => `${p}  abc123`)
						.join("\n"),
					stderr: "",
					exitCode: 0,
				};
			}
			if (args[0] === "runtime" && args[1] === "status") {
				const profile = args[args.indexOf("--profile") + 1];
				const state = states[profile] ?? "stopped";
				return {
					stdout: JSON.stringify({ ok: true, profile, state }),
					stderr: "",
					exitCode: 0,
				};
			}
			if (args[0] === "runtime" && args[1] === "start") {
				const profile = args[args.indexOf("--profile") + 1];
				states[profile] = "ready";
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			if (args[0] === "runtime" && args[1] === "stop") {
				const profile = args[args.indexOf("--profile") + 1];
				states[profile] = "stopped";
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			if (args[0] === "launch") {
				states["new-profile"] = "ready";
				return { stdout: "", stderr: "", exitCode: 0 };
			}
			return { stdout: "", stderr: "unknown", exitCode: 1 };
		},
	};
}

describe("StrataAdapter", () => {
	const baseCfg: ServerConfig = {
		id: "strata",
		provider: "strata",
		adapter: "strata-runtime",
		strataStartWaitSeconds: 120,
		strataStopWaitSeconds: 30,
		launchFallbacks: {
			"new-profile": ["launch", "--preset", "New", "--no-tui", "--yes"],
		},
	};

	it("inspects profiles and distinguishes ready, starting, and stopped", async () => {
		const calls: string[][] = [];
		const adapter = new StrataAdapter(
			baseCfg,
			makeRunner({ "p-128k": "stopped", "p-256k": "starting" }, calls),
		);
		const units = await adapter.inspect();
		assert.equal(units.length, 2);
		assert.equal(units.find((u) => u.modelId === "p-128k")?.state, "stopped");
		assert.equal(units.find((u) => u.modelId === "p-256k")?.state, "starting");
	});

	it("stops sibling profiles and starts target profile cleanly", async () => {
		const states: Record<string, string> = { "p-128k": "ready", "p-256k": "stopped" };
		const calls: string[][] = [];
		const adapter = new StrataAdapter(baseCfg, makeRunner(states, calls));

		const stopped = await adapter.stopOthers("p-256k", silentSink);
		assert.equal(stopped, true);
		assert.equal(states["p-128k"], "stopped");

		const { startedByUs } = await adapter.start("p-256k", silentSink);
		assert.equal(startedByUs, true);
		assert.equal(states["p-256k"], "ready");
	});

	it("uses launchFallbacks when profile is not yet registered", async () => {
		const states: Record<string, string> = { "p-128k": "stopped" };
		const calls: string[][] = [];
		const adapter = new StrataAdapter(baseCfg, makeRunner(states, calls));

		const { startedByUs } = await adapter.start("new-profile", silentSink);
		assert.equal(startedByUs, true);
		assert.equal(calls.some((c) => c[0] === "launch"), true);
	});
});
