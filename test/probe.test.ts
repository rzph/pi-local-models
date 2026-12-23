import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { registerDiscoveredProviders, scanLocalEndpoints } from "../src/discovery.ts";
import { probeReady, probeServer } from "../src/probe.ts";
import type { PiExtensionAPI, PiProviderConfig } from "../src/types.ts";

function startMockServer(handler: (url: string) => { status: number; body: unknown }): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			const { status, body } = handler(req.url ?? "/");
			res.writeHead(status, { "content-type": "application/json" });
			res.end(typeof body === "string" ? body : JSON.stringify(body));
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

describe("probe & discovery", () => {
	it("extracts Strata backend, real 256K context window, and vision capability", async () => {
		const { server, port } = await startMockServer((url) => {
			if (url === "/v1/models") {
				return {
					status: 200,
					body: {
						object: "list",
						data: [
							{
								id: "qwen4-35b-a3b-gsq-rco-q4_k_s",
								owned_by: "strata",
								status: { value: "loaded" },
								context_length: 262144,
								limit: { context: 262144, output: 262136 },
								architecture: { input_modalities: ["text", "image"] },
							},
						],
					},
				};
			}
			if (url === "/health") {
				return { status: 200, body: { status: "ok", service: "strata", max_context: 262144, images: true, loaded: true } };
			}
			return { status: 404, body: {} };
		});

		try {
			const result = await probeServer(`http://127.0.0.1:${port}`);
			assert.equal(result.ok, true);
			assert.equal(result.backend, "strata");
			assert.equal(result.models.length, 1);
			assert.equal(result.models[0].contextWindow, 262144);
			assert.equal(result.models[0].maxTokens, 16384);
			assert.deepEqual(result.models[0].input, ["text", "image"]);
			assert.equal(result.models[0].reasoning, true);
			assert.equal(await probeReady(`http://127.0.0.1:${port}/health`), true);
		} finally {
			await closeServer(server);
		}
	});

	it("treats loading health response as not ready", async () => {
		const { server, port } = await startMockServer(() => ({
			status: 200,
			body: { status: "loading", loaded: false },
		}));
		try {
			assert.equal(await probeReady(`http://127.0.0.1:${port}/health`), false);
		} finally {
			await closeServer(server);
		}
	});

	it("discovers unmanaged local servers, skips configured ones, and registers/unregisters providers", async () => {
		const { server, port } = await startMockServer((url) => {
			if (url === "/v1/models") {
				return {
					status: 200,
					body: { data: [{ id: "dory", owned_by: "llamacpp" }] },
				};
			}
			if (url === "/props") {
				return { status: 200, body: { default_generation_settings: { n_ctx: 32768 } } };
			}
			return { status: 404, body: {} };
		});

		try {
			const found = await scanLocalEndpoints(
				{
					enabled: true,
					ports: [port],
					host: "127.0.0.1",
					scanLan: false,
					scanTailscale: false,
					extraHosts: [],
					timeoutMs: 1_000,
					registerProviders: true,
					providerPrefix: "local",
				},
				[],
			);
			assert.equal(found.length, 1);
			assert.equal(found[0].providerName, "local-llamacpp");
			assert.equal(found[0].probe.models[0].contextWindow, 32768);

			// Skips when already configured on same port (including localhost vs 127.0.0.1!)
			const skipped = await scanLocalEndpoints(
				{
					enabled: true,
					ports: [port],
					host: "127.0.0.1",
					scanLan: false,
					scanTailscale: false,
					extraHosts: [],
					timeoutMs: 1_000,
					registerProviders: true,
					providerPrefix: "local",
				},
				[{ id: "dory", provider: "dory", adapter: "http", baseUrl: `http://localhost:${port}/v1` }],
			);
			assert.equal(skipped.length, 0);

			// Dynamic register + unregister when server disappears
			const registered = new Map<string, PiProviderConfig>();
			const pi: PiExtensionAPI = {
				on: () => {},
				registerProvider: (name, cfg) => registered.set(name, cfg),
				unregisterProvider: (name) => registered.delete(name),
			};
			const tracked = new Set<string>();
			registerDiscoveredProviders(pi, found, tracked);
			assert.equal(registered.has("local-llamacpp"), true);
			assert.equal(registered.get("local-llamacpp")?.models?.[0].contextWindow, 32768);

			registerDiscoveredProviders(pi, [], tracked);
			assert.equal(registered.has("local-llamacpp"), false);
		} finally {
			await closeServer(server);
		}
	});

	it("notifies once with setup hint on startup when zero-config port scan finds nothing", async () => {
		const { createLocalModelsExtension } = await import("../src/index.ts");
		const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");

		const dir = mkdtempSync(join(tmpdir(), "pi-lm-hint-"));
		const cfgPath = join(dir, "local-models.json");
		// Pick a closed ephemeral port so scan finds nothing reliably.
		const net = await import("node:net");
		const closedPort = await new Promise<number>((resolve) => {
			const s = net.createServer();
			s.listen(0, "127.0.0.1", () => {
				const port = (s.address() as AddressInfo).port;
				s.close(() => resolve(port));
			});
		});
		writeFileSync(cfgPath, JSON.stringify({ discovery: { enabled: true, ports: [closedPort], timeoutMs: 200 }, servers: [] }));

		try {
			let sessionStart: ((event: any, ctx: any) => Promise<void>) | undefined;
			const pi: PiExtensionAPI = {
				on: (ev, fn) => {
					if (ev === "session_start") sessionStart = fn;
				},
			};
			await createLocalModelsExtension(pi, { agentDir: dir, home: dir, explicitPath: cfgPath });

			const notices: string[] = [];
			const ctx = {
				sessionManager: { getEntries: () => [] },
				ui: { notify: (m: string) => notices.push(m), setStatus: () => {} },
			};
			await sessionStart!({ reason: "startup" }, ctx);
			await sessionStart!({ reason: "startup" }, ctx);

			assert.equal(notices.length, 1);
			assert.match(notices[0], /\/skill:setup-local-models/);
			assert.match(notices[0], /\/local-models init/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
