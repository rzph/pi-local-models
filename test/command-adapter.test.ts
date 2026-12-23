import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAdapter } from "../src/adapters/command.ts";
import type { ExecRunner } from "../src/exec.ts";
import type { NotifySink, ServerConfig } from "../src/types.ts";

const sink: NotifySink = { notify: () => {}, setStatus: () => {} };

describe("CommandAdapter", () => {
	it("drives lifecycle script commands (start/stop/status) cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-cmd-"));
		try {
			let running = false;
			const calls: string[][] = [];
			const runner: ExecRunner = {
				async exec(_cmd, args) {
					calls.push(args);
					if (args[0] === "status") {
						return running
							? { stdout: "running (pid 1234)", stderr: "", exitCode: 0 }
							: { stdout: "stopped", stderr: "", exitCode: 1 };
					}
					if (args[0] === "start") {
						running = true;
						return { stdout: "ready", stderr: "", exitCode: 0 };
					}
					if (args[0] === "stop") {
						running = false;
						return { stdout: "stopped", stderr: "", exitCode: 0 };
					}
					return { stdout: "", stderr: "", exitCode: 1 };
				},
			};

			const cfg: ServerConfig = {
				id: "dory",
				provider: "dory",
				adapter: "command",
				commands: {
					start: ["/fake/dory-server.sh", "start"],
					stop: ["/fake/dory-server.sh", "stop"],
					status: ["/fake/dory-server.sh", "status"],
				},
				statusRunningPattern: "running",
			};

			const adapter = new CommandAdapter(cfg, dir, runner);
			assert.equal(await adapter.getState(), "stopped");

			const { startedByUs } = await adapter.start(undefined, sink);
			assert.equal(startedByUs, true);
			assert.equal(await adapter.getState(), "ready");

			// Second start is a no-op because live status is already ready.
			const second = await adapter.start(undefined, sink);
			assert.equal(second.startedByUs, false);

			const stopped = await adapter.stop(undefined, sink);
			assert.equal(stopped, true);
			assert.equal(await adapter.getState(), "stopped");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("spawns a detached managed daemon, probes HTTP readiness, and stops it cleanly by PID file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-daemon-"));
		const portFile = join(dir, "port.txt");
		const serverScript = join(dir, "mock-server.mjs");
		writeFileSync(
			serverScript,
			`
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const port = Number(process.argv[2]);
const server = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  if (req.url === "/health") {
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  res.end(JSON.stringify({ data: [{ id: "tiny-local", owned_by: "llamacpp", context_length: 8192 }] }));
});
server.listen(port, "127.0.0.1", () => {
  writeFileSync(${JSON.stringify(portFile)}, String(port));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
		);

		// Pick a free ephemeral port first.
		const net = await import("node:net");
		const freePort = await new Promise<number>((resolve) => {
			const s = net.createServer();
			s.listen(0, "127.0.0.1", () => {
				const addr = s.address() as { port: number };
				s.close(() => resolve(addr.port));
			});
		});

		const cfg: ServerConfig = {
			id: "mock-llama",
			provider: "mock",
			adapter: "command",
			baseUrl: `http://127.0.0.1:${freePort}/v1`,
			probeUrl: `http://127.0.0.1:${freePort}/health`,
			startTimeoutMs: 10_000,
			stopTimeoutMs: 5_000,
			start: {
				command: process.execPath,
				args: [serverScript, String(freePort)],
			},
		};

		const adapter = new CommandAdapter(cfg, dir);
		try {
			assert.equal(await adapter.getState(), "stopped");
			const { startedByUs } = await adapter.start(undefined, sink);
			assert.equal(startedByUs, true);
			assert.equal(await adapter.getState(), "ready");
			assert.equal(existsSync(join(dir, "mock-llama.pid")), true);

			const units = await adapter.inspect();
			assert.equal(units[0].state, "ready");
			assert.equal(units[0].contextWindow, 8192);
			assert.equal(units[0].modelId, "tiny-local");

			const stopped = await adapter.stop(undefined, sink);
			assert.equal(stopped, true);
			assert.equal(await adapter.getState(), "stopped");
			assert.equal(existsSync(join(dir, "mock-llama.pid")), false);
		} finally {
			await adapter.stop(undefined, sink).catch(() => {});
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
