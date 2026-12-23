import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAdapter } from "../src/adapters/command.ts";
import { HttpAdapter } from "../src/adapters/http.ts";
import { StrataAdapter } from "../src/adapters/strata.ts";
import { autoselectLoadedModel } from "../src/autoselect.ts";
import { registerLocalModelsCommand } from "../src/commands.ts";
import { parseConfigObject } from "../src/config.ts";
import { syncLiveContextWindow } from "../src/context-sync.ts";
import type { ExecRunner } from "../src/exec.ts";
import { FileLock } from "../src/lock.ts";
import { LocalModelManager } from "../src/manager.ts";
import { normalizeServerRoot, probeServer } from "../src/probe.ts";
import type {
	BackendAdapter,
	NotifySink,
	PiContext,
	PiExtensionAPI,
} from "../src/types.ts";

const sink: NotifySink = { notify: () => {}, setStatus: () => {} };

function startMockServer(
	handler: (url: string, auth?: string) => { status: number; body: unknown },
): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			const { status, body } = handler(req.url ?? "/", req.headers.authorization);
			res.writeHead(status, { "content-type": "application/json" });
			res.end(JSON.stringify(body));
		});
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address() as AddressInfo;
			resolve({ server, port: addr.port });
		});
	});
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve) => server.close(() => resolve()));
}

describe("audit regression suite", () => {
	it("normalizeServerRoot strips /health, /v1/models, /props, /api/tags properly", () => {
		assert.equal(normalizeServerRoot("http://127.0.0.1:8081/health"), "http://127.0.0.1:8081");
		assert.equal(normalizeServerRoot("http://127.0.0.1:8080/v1/models"), "http://127.0.0.1:8080");
		assert.equal(normalizeServerRoot("http://127.0.0.1:8080/v1/"), "http://127.0.0.1:8080");
		assert.equal(normalizeServerRoot("http://127.0.0.1:11434/api/tags"), "http://127.0.0.1:11434");
		assert.equal(normalizeServerRoot("http://proxy.local/llm/v1"), "http://proxy.local/llm");
	});

	it("probeServer sends Authorization header to /health and /props and marks HTTP 503 loading as not ready", async () => {
		let loading = true;
		const seenAuth: Record<string, string | undefined> = {};
		const { server, port } = await startMockServer((url, auth) => {
			seenAuth[url] = auth;
			if (url === "/health") {
				return loading
					? { status: 503, body: { error: { message: "Loading model" } } }
					: { status: 200, body: { status: "ok" } };
			}
			if (url === "/v1/models") {
				return { status: 200, body: { data: [{ id: "m1", owned_by: "llamacpp" }] } };
			}
			if (url === "/props") {
				return { status: 200, body: { default_generation_settings: { n_ctx: 16384 } } };
			}
			return { status: 404, body: {} };
		});

		try {
			const r1 = await probeServer(`http://127.0.0.1:${port}/health`, { apiKey: "secret-key" });
			assert.equal(r1.ok, false);
			assert.equal(r1.activeModelId, undefined);
			assert.equal(seenAuth["/health"], "Bearer secret-key");
			assert.equal(seenAuth["/props"], "Bearer secret-key");

			loading = false;
			const r2 = await probeServer(`http://127.0.0.1:${port}/health`, { apiKey: "secret-key" });
			assert.equal(r2.ok, true);
			assert.equal(r2.models[0].contextWindow, 16384);
		} finally {
			await closeServer(server);
		}
	});

	it("CommandAdapter throws timeout instead of spawning duplicate server when stuck in starting", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-stuck-"));
		let startCalls = 0;
		const runner: ExecRunner = {
			async exec(_cmd, args) {
				if (args[0] === "status") return { stdout: "starting/unhealthy", stderr: "", exitCode: 1 };
				if (args[0] === "start") {
					startCalls += 1;
					return { stdout: "", stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [
						{
							id: "stuck",
							provider: "stuck",
							adapter: "command",
							startTimeoutMs: 1_000,
							commands: { start: ["s", "start"], status: ["s", "status"] },
						},
					],
				},
				{ agentDir: dir, home: dir },
			);
			const adapter = new CommandAdapter(cfg.servers[0], dir, runner);
			await assert.rejects(() => adapter.start(undefined, sink), /stayed in starting state/);
			assert.equal(startCalls, 0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("HttpAdapter in exclusive vramGroup (Ollama JIT) evicts GPU sibling without false unreachable warning", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-jit-"));
		const { server, port } = await startMockServer((url) => {
			if (url === "/api/tags") return { status: 200, body: { models: [{ name: "qwen3:8b" }] } };
			if (url === "/api/ps") return { status: 200, body: { models: [] } };
			return { status: 404, body: {} };
		});

		try {
			let doryRunning = true;
			const runner: ExecRunner = {
				async exec(cmd, args) {
					if (cmd === "dory" && args[0] === "status") {
						return doryRunning
							? { stdout: "running", stderr: "", exitCode: 0 }
							: { stdout: "stopped", stderr: "", exitCode: 1 };
					}
					if (cmd === "dory" && args[0] === "stop") {
						doryRunning = false;
						return { stdout: "stopped", stderr: "", exitCode: 0 };
					}
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			};

			const cfg = parseConfigObject(
				{
					stateDir: dir,
					cooldownMs: 0,
					servers: [
						{
							id: "dory",
							provider: "dory",
							adapter: "command",
							vramGroup: "gpu0",
							exclusive: true,
							commands: { start: ["dory", "start"], stop: ["dory", "stop"], status: ["dory", "status"] },
						},
						{
							id: "ollama",
							provider: "ollama",
							adapter: "http",
							vramGroup: "gpu0",
							exclusive: true,
							baseUrl: `http://127.0.0.1:${port}/v1`,
						},
					],
				},
				{ agentDir: dir, home: dir },
			);

			const notices: string[] = [];
			const captureSink: NotifySink = { notify: (m) => notices.push(m), setStatus: () => {} };
			const manager = new LocalModelManager(cfg, {
				ownedRegistry: new Map(),
				adapters: new Map<string, BackendAdapter>([
					["dory", new CommandAdapter(cfg.servers[0], dir, runner)],
					["ollama", new HttpAdapter(cfg.servers[1], runner)],
				]),
			});

			await manager.ensureReady({ provider: "ollama", id: "qwen3:8b" }, captureSink);
			assert.equal(doryRunning, false);
			assert.equal(notices.some((n) => /not reachable/i.test(n)), false);
		} finally {
			await closeServer(server);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("StrataAdapter respects config.models scoping in stop() and stopOthers()", async () => {
		const stopped: string[] = [];
		const runner: ExecRunner = {
			async exec(_cmd, args) {
				if (args[0] === "profile") return { stdout: "a 1\nb 2\nc 3\n", stderr: "", exitCode: 0 };
				if (args[0] === "runtime" && args[1] === "status") {
					const p = args[args.indexOf("--profile") + 1];
					return { stdout: JSON.stringify({ state: "ready", profile: p }), stderr: "", exitCode: 0 };
				}
				if (args[0] === "runtime" && args[1] === "stop") {
					stopped.push(args[args.indexOf("--profile") + 1]);
					return { stdout: "", stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const adapter = new StrataAdapter(
			{ id: "s0", provider: "strata", adapter: "strata-runtime", models: ["a", "b"] },
			runner,
		);
		await adapter.stopOthers("a", sink);
		assert.deepEqual(stopped, ["b"]); // Must NOT touch profile "c"!
	});

	it("clamps maxTokens when live contextWindow shrinks and preserves colons in /local-models start", async () => {
		const { server, port } = await startMockServer((url) => {
			if (url === "/v1/models") {
				return { status: 200, body: { data: [{ id: "qwen3:8b", context_length: 4096 }] } };
			}
			return { status: 404, body: {} };
		});
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-colon-"));
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [
						{ id: "ollama", provider: "ollama", adapter: "http", baseUrl: `http://127.0.0.1:${port}/v1` },
					],
				},
				{ agentDir: dir, home: dir },
			);
			const manager = new LocalModelManager(cfg, { ownedRegistry: new Map() });
			const activeModel = { provider: "ollama", id: "qwen3:8b", contextWindow: 32768, maxTokens: 16384 };
			const pi: PiExtensionAPI = { on: () => {} };

			await syncLiveContextWindow(pi, manager, { model: activeModel }, sink, [], new Set());
			assert.equal(activeModel.contextWindow, 4096);
			assert.equal(activeModel.maxTokens, 4096);

			// Verify /local-models start ollama:qwen3:8b passes full "qwen3:8b" (not truncated "qwen3")
			let receivedModelId: string | undefined;
			const origEnsure = manager.ensureReady.bind(manager);
			manager.ensureReady = async (m, s) => {
				receivedModelId = m?.id;
				return origEnsure(m, s);
			};

			let handler: ((args: string, ctx: PiContext) => Promise<void> | void) | undefined;
			const cmdPi: PiExtensionAPI = {
				on: () => {},
				registerCommand: (_name, opts) => {
					handler = opts.handler;
				},
			};
			registerLocalModelsCommand(cmdPi, {
				getManager: () => manager,
				getDiscovered: () => [],
				setDiscovered: () => {},
				registeredDynamicProviders: new Set(),
				makeSink: () => sink,
			});
			await handler!("start ollama:qwen3:8b", {});
			assert.equal(receivedModelId, "qwen3:8b");
		} finally {
			await closeServer(server);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("autoselect respects ctx.scopedModels and skips when pi.setModel is unavailable", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-scope-"));
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [{ id: "strata", provider: "strata", adapter: "strata-runtime" }],
				},
				{ agentDir: dir, home: dir },
			);
			const manager = new LocalModelManager(cfg, {
				ownedRegistry: new Map(),
				adapters: new Map([
					[
						"strata",
						{
							config: cfg.servers[0],
							async inspect() {
								return [{ serverId: "strata", provider: "strata", modelId: "256k", state: "ready" as const }];
							},
							async getState() {
								return "ready" as const;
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
						},
					],
				]),
			});

			const ctxBase: PiContext = {
				model: { provider: "strata", id: "128k" },
				scopedModels: [{ model: { provider: "strata", id: "128k" } }],
				modelRegistry: {
					find: (p, id) => ({ provider: p, id }),
					getAvailable: () => [
						{ provider: "strata", id: "128k" },
						{ provider: "strata", id: "256k" },
					],
				},
				sessionManager: { getEntries: () => [] },
			};

			// Out of scopedModels -> must not switch to 256k!
			const r1 = await autoselectLoadedModel({ on: () => {}, setModel: async () => true }, manager, ctxBase, sink, {
				reason: "startup",
				argv: ["node", "pi"],
			});
			assert.equal(r1.switched, false);

			// Without pi.setModel -> must NOT falsely claim switched=true!
			const r2 = await autoselectLoadedModel(
				{ on: () => {} },
				manager,
				{ ...ctxBase, scopedModels: [] },
				sink,
				{ reason: "startup", argv: ["node", "pi"] },
			);
			assert.equal(r2.switched, false);
			assert.equal(r2.reasonSkipped, "setModel-unavailable");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("FileLock bounds in-process waiting by timeoutMs", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-inproc-"));
		const lock = new FileLock(join(dir, "vram.lock"));
		try {
			let releaseFirst!: () => void;
			const first = lock.withLock(
				() =>
					new Promise<void>((resolve) => {
						releaseFirst = resolve;
					}),
				{ timeoutMs: 5_000 },
			);
			// Wait a tick so first holds the lock
			await new Promise((r) => setTimeout(r, 30));
			await assert.rejects(
				() => lock.withLock(async () => "never", { timeoutMs: 80 }),
				/Timed out waiting for in-process VRAM lock/,
			);
			releaseFirst();
			await first;
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects command server specifying both commands and start and validates numeric minimums", () => {
		assert.throws(
			() =>
				parseConfigObject({
					servers: [
						{
							id: "both",
							provider: "p",
							adapter: "command",
							commands: { start: ["a"] },
							start: { command: "b" },
						},
					],
				}),
			/cannot specify both/,
		);
		assert.throws(
			() => parseConfigObject({ lockTimeoutMs: 500 }),
			/lockTimeoutMs must be an integer >= 1000/,
		);
		const disabledLog = parseConfigObject({ autoselect: { logFile: "" } });
		assert.equal(disabledLog.autoselect.logFile, undefined);
	});
});
