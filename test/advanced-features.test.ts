import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAdapter } from "../src/adapters/command.ts";
import { HttpAdapter } from "../src/adapters/http.ts";
import { loadConfig, parseConfigObject } from "../src/config.ts";
import { syncLiveContextWindow } from "../src/context-sync.ts";
import type { ExecRunner } from "../src/exec.ts";
import { createLocalModelsExtension } from "../src/index.ts";
import { LocalModelManager } from "../src/manager.ts";
import type {
	BackendAdapter,
	NotifySink,
	PiExtensionAPI,
	PiProviderConfig,
} from "../src/types.ts";

const silentSink: NotifySink = { notify: () => {}, setStatus: () => {} };

function startMockServer(handler: (url: string) => { status: number; body: unknown }): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			const { status, body } = handler(req.url ?? "/");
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

describe("unloadCommand for external/systemd & command servers", () => {
	it("runs unloadCommand on an http server sharing vramGroup without killing any process", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-unload-"));
		let ollamaLoaded = true;
		const { server, port } = await startMockServer((url) => {
			if (url === "/api/tags") return { status: 200, body: { models: [{ name: "qwen3:8b" }] } };
			if (url === "/api/ps") {
				return { status: 200, body: { models: ollamaLoaded ? [{ name: "qwen3:8b", context_length: 32768 }] : [] } };
			}
			return { status: 404, body: {} };
		});

		try {
			const calls: string[][] = [];
			const runner: ExecRunner = {
				async exec(cmd, args) {
					calls.push([cmd, ...args]);
					if (cmd === "ollama" && args[0] === "stop") {
						ollamaLoaded = false;
						return { stdout: "", stderr: "", exitCode: 0 };
					}
					if (cmd === "fake-start") {
						return { stdout: "started", stderr: "", exitCode: 0 };
					}
					if (cmd === "fake-status") {
						return { stdout: "stopped", stderr: "", exitCode: 1 };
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
							id: "ollama-systemd",
							provider: "ollama",
							adapter: "http",
							vramGroup: "gpu0",
							exclusive: true,
							baseUrl: `http://127.0.0.1:${port}/v1`,
							unloadCommand: ["ollama", "stop", "qwen3:8b"],
						},
						{
							id: "dory",
							provider: "dory",
							adapter: "command",
							vramGroup: "gpu0",
							exclusive: true,
							commands: {
								start: ["fake-start"],
								status: ["fake-status"],
							},
						},
					],
				},
				{ agentDir: dir, home: dir },
			);

			const adapters = new Map<string, BackendAdapter>([
				["ollama-systemd", new HttpAdapter(cfg.servers[0], runner)],
				["dory", new CommandAdapter(cfg.servers[1], dir, runner)],
			]);
			const manager = new LocalModelManager(cfg, { adapters });

			await manager.ensureReady({ provider: "dory", id: "dory-4b" }, silentSink);

			assert.equal(ollamaLoaded, false);
			assert.equal(
				calls.some((c) => c[0] === "ollama" && c[1] === "stop" && c[2] === "qwen3:8b"),
				true,
			);
			assert.equal(calls.some((c) => c[0] === "fake-start"), true);
		} finally {
			await closeServer(server);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("uses unloadCommand on command adapter during VRAM eviction while keeping stop for explicit stops", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-cmd-unload-"));
		try {
			const calls: string[] = [];
			let running = true;
			const runner: ExecRunner = {
				async exec(cmd, args) {
					const full = [cmd, ...args].join(" ");
					calls.push(full);
					if (cmd === "my-status") {
						return running
							? { stdout: "running", stderr: "", exitCode: 0 }
							: { stdout: "stopped", stderr: "", exitCode: 1 };
					}
					if (cmd === "my-stop") running = false;
					return { stdout: "", stderr: "", exitCode: 0 };
				},
			};

			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [
						{
							id: "svc",
							provider: "svc",
							adapter: "command",
							commands: { start: ["my-start"], stop: ["my-stop"], status: ["my-status"] },
							unloadCommand: ["my-unload"],
						},
					],
				},
				{ agentDir: dir, home: dir },
			);
			const adapter = new CommandAdapter(cfg.servers[0], dir, runner);

			assert.equal(await adapter.releaseVram(undefined, silentSink), true);
			assert.equal(calls.includes("my-unload"), true);
			assert.equal(calls.includes("my-stop"), false);

			assert.equal(await adapter.stop(undefined, silentSink), true);
			assert.equal(calls.includes("my-stop"), true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("live contextWindow sync before agent turns", () => {
	it("updates ctx.model.contextWindow, refreshes dynamic provider, and notifies user", async () => {
		let liveCtx = 65536;
		const { server, port } = await startMockServer((url) => {
			if (url === "/v1/models") {
				return {
					status: 200,
					body: {
						data: [{ id: "qwen4-local", owned_by: "llamacpp", context_length: liveCtx }],
					},
				};
			}
			return { status: 404, body: {} };
		});

		const dir = mkdtempSync(join(tmpdir(), "pi-lm-ctx-"));
		try {
			const cfg = parseConfigObject(
				{
					stateDir: dir,
					servers: [
						{
							id: "local-box",
							provider: "local-box",
							adapter: "http",
							baseUrl: `http://127.0.0.1:${port}/v1`,
							registerProvider: true,
						},
					],
				},
				{ agentDir: dir, home: dir },
			);
			const manager = new LocalModelManager(cfg);
			const registered = new Map<string, PiProviderConfig>();
			const pi: PiExtensionAPI = {
				on: () => {},
				registerProvider: (name, p) => registered.set(name, p),
			};

			const notices: string[] = [];
			const sink: NotifySink = { notify: (m) => notices.push(m), setStatus: () => {} };
			const activeModel = { provider: "local-box", id: "qwen4-local", contextWindow: 131072 };

			// 1. Live server has 65536 while Pi thinks 131072 -> updates both ctx.model and registered provider.
			const r1 = await syncLiveContextWindow(pi, manager, { model: activeModel }, sink, [], new Set());
			assert.equal(r1.updated, true);
			assert.equal(activeModel.contextWindow, 65536);
			assert.equal(registered.get("local-box")?.models?.[0].contextWindow, 65536);
			assert.match(notices[0], /131072 → 65536/);

			// 2. Unchanged on next turn -> no notification.
			const r2 = await syncLiveContextWindow(pi, manager, { model: activeModel }, sink, [], new Set());
			assert.equal(r2.updated, false);
			assert.equal(notices.length, 1);

			// 3. Server restarts with 262144 -> updates again!
			liveCtx = 262144;
			const r3 = await syncLiveContextWindow(pi, manager, { model: activeModel }, sink, [], new Set());
			assert.equal(r3.updated, true);
			assert.equal(activeModel.contextWindow, 262144);
			assert.match(notices[1], /65536 → 262144/);

			// 4. Cloud model -> skipped immediately with zero changes.
			const cloudModel = { provider: "anthropic", id: "claude-sonnet", contextWindow: 200000 };
			const r4 = await syncLiveContextWindow(pi, manager, { model: cloudModel }, sink, [], new Set());
			assert.equal(r4.updated, false);
			assert.equal(cloudModel.contextWindow, 200000);
		} finally {
			await closeServer(server);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("project-local .pi/local-models.json with trust check & extendsGlobal", () => {
	it("merges global + project config when trusted and ignores untrusted projects", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-lm-proj-"));
		const agentDir = join(root, "agent");
		const projectDir = join(root, "my-repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".pi"), { recursive: true });

		writeFileSync(
			join(agentDir, "local-models.json"),
			JSON.stringify({
				discovery: { enabled: false },
				servers: [
					{ id: "global-a", provider: "ga", adapter: "http", baseUrl: "http://127.0.0.1:8080/v1" },
					{ id: "shared", provider: "sh", adapter: "http", baseUrl: "http://127.0.0.1:8081/v1" },
				],
			}),
		);

		writeFileSync(
			join(projectDir, ".pi", "local-models.json"),
			JSON.stringify({
				extendsGlobal: true,
				discovery: { enabled: false },
				servers: [
					{ id: "shared", provider: "sh", adapter: "http", baseUrl: "http://127.0.0.1:9091/v1" },
					{ id: "proj-only", provider: "po", adapter: "http", baseUrl: "http://127.0.0.1:9092/v1" },
				],
			}),
		);

		try {
			// Direct loadConfig check for extendsGlobal merge
			const merged = loadConfig({ agentDir, home: root, cwd: projectDir, trustProject: true });
			assert.equal(merged.servers.length, 3);
			assert.equal(merged.servers.find((s) => s.id === "global-a")?.baseUrl, "http://127.0.0.1:8080/v1");
			assert.equal(merged.servers.find((s) => s.id === "shared")?.baseUrl, "http://127.0.0.1:9091/v1");
			assert.equal(merged.servers.find((s) => s.id === "proj-only")?.baseUrl, "http://127.0.0.1:9092/v1");

			// Extension runtime trust gate
			let sessionStart: ((e: any, ctx: any) => Promise<void>) | undefined;
			const pi: PiExtensionAPI = {
				on: (ev, fn) => {
					if (ev === "session_start") sessionStart = fn;
				},
			};
			const { getManager } = await createLocalModelsExtension(pi, { agentDir, home: root });
			assert.equal(getManager().config.servers.length, 2);

			// Untrusted project -> warns once, keeps global config
			const notices: string[] = [];
			await sessionStart!(
				{ reason: "startup" },
				{
					cwd: projectDir,
					isProjectTrusted: () => false,
					sessionManager: { getEntries: () => [] },
					ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
				},
			);
			assert.equal(getManager().config.servers.length, 2);
			assert.equal(notices.some((n) => /not trusted/i.test(n)), true);

			// Trusted project -> switches to merged project config!
			await sessionStart!(
				{ reason: "startup" },
				{
					cwd: projectDir,
					isProjectTrusted: () => true,
					sessionManager: { getEntries: () => [] },
					ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
				},
			);
			assert.equal(getManager().config.servers.length, 3);
			assert.equal(getManager().config.servers.find((s) => s.id === "proj-only")?.provider, "po");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
