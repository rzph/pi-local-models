import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
	deduplicateEndpoints,
	parseArpCommandOutput,
	parseLinuxArpTable,
	parseTailscaleStatusJson,
} from "../src/discovery.ts";
import { probeServer } from "../src/probe.ts";

function startMockServer(
	handler: (method: string, url: string, body: string) => { status: number; body: unknown },
): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer((req, res) => {
			let raw = "";
			req.on("data", (chunk) => {
				raw += chunk;
			});
			req.on("end", () => {
				const { status, body } = handler(req.method ?? "GET", req.url ?? "/", raw);
				res.writeHead(status, { "content-type": "application/json" });
				res.end(typeof body === "string" ? body : JSON.stringify(body));
			});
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

describe("Ollama /api/show + /api/ps probing", () => {
	it("extracts real num_ctx, vision, thinking, and VRAM-loaded status from Ollama endpoints", async () => {
		let loadedModels: Array<{ name: string; context_length?: number }> = [
			{ name: "qwen3-vl:8b", context_length: 65536 },
		];

		const { server, port } = await startMockServer((method, url, body) => {
			if (url === "/api/tags") {
				return {
					status: 200,
					body: {
						models: [{ name: "llama3.2:3b" }, { name: "qwen3-vl:8b" }],
					},
				};
			}
			if (url === "/api/ps") {
				return { status: 200, body: { models: loadedModels } };
			}
			if (method === "POST" && url === "/api/show") {
				const parsed = JSON.parse(body || "{}");
				if (parsed.name === "qwen3-vl:8b") {
					return {
						status: 200,
						body: {
							capabilities: ["completion", "vision", "thinking"],
							model_info: { "qwen3vl.context_length": 131072 },
						},
					};
				}
				return {
					status: 200,
					body: {
						parameters: "num_ctx 16384\ntemperature 0.7",
						capabilities: ["completion"],
						model_info: { "llama.context_length": 131072 },
					},
				};
			}
			return { status: 404, body: {} };
		});

		try {
			// 1. One model loaded in /api/ps -> activeModelId points to the loaded one, with its active context_length.
			const res1 = await probeServer(`http://127.0.0.1:${port}`);
			assert.equal(res1.ok, true);
			assert.equal(res1.backend, "ollama");
			assert.equal(res1.activeModelId, "qwen3-vl:8b");

			const qwen = res1.models.find((m) => m.id === "qwen3-vl:8b")!;
			assert.equal(qwen.loaded, true);
			assert.equal(qwen.contextWindow, 65536); // /api/ps active context_length wins
			assert.deepEqual(qwen.input, ["text", "image"]);
			assert.equal(qwen.reasoning, true);

			const llama = res1.models.find((m) => m.id === "llama3.2:3b")!;
			assert.equal(llama.loaded, false);
			assert.equal(llama.contextWindow, 16384); // parameters num_ctx wins over model_info
			assert.deepEqual(llama.input, ["text"]);
			assert.equal(llama.reasoning, false);

			// 2. When /api/ps is empty (nothing loaded in VRAM), activeModelId must be undefined!
			loadedModels = [];
			const res2 = await probeServer(`http://127.0.0.1:${port}`);
			assert.equal(res2.ok, true);
			assert.equal(res2.activeModelId, undefined);
			assert.equal(res2.models.every((m) => m.loaded === false), true);
		} finally {
			await closeServer(server);
		}
	});
});

describe("LAN ARP, Tailscale & multi-address deduplication", () => {
	it("parses Linux /proc/net/arp and skips incomplete/broadcast/multicast entries", () => {
		const sample = [
			"IP address       HW type     Flags       HW address            Mask     Device",
			"192.168.1.1      0x1         0x2         aa:bb:cc:dd:ee:01     *        eth0",
			"192.168.1.42     0x1         0x2         aa:bb:cc:dd:ee:42     *        eth0",
			"192.168.1.99     0x1         0x0         00:00:00:00:00:00     *        eth0",
			"224.0.0.251      0x1         0x2         01:00:5e:00:00:fb     *        eth0",
			"192.168.1.255    0x1         0x2         ff:ff:ff:ff:ff:ff     *        eth0",
		].join("\n");
		assert.deepEqual(parseLinuxArpTable(sample), ["192.168.1.1", "192.168.1.42"]);
	});

	it("parses arp -a output cleanly", () => {
		const sample = [
			"workstation.local (192.168.1.50) at aa:bb:cc:dd:ee:50 on en0 ifscope [ethernet]",
			"? (192.168.1.51) at (incomplete) on en0 ifscope [ethernet]",
			"? (169.254.1.2) at aa:bb:cc:dd:ee:99 on en0",
		].join("\n");
		assert.deepEqual(parseArpCommandOutput(sample), ["192.168.1.50"]);
	});

	it("parses tailscale status --json and keeps only online IPv4 peers", () => {
		const json = JSON.stringify({
			Peer: {
				k1: { Online: true, HostName: "gpu-rig", DNSName: "gpu-rig.tail123.ts.net.", TailscaleIPs: ["100.64.0.10", "fd7a::1"] },
				k2: { Online: false, HostName: "laptop", DNSName: "laptop.tail123.ts.net.", TailscaleIPs: ["100.64.0.11"] },
			},
		});
		const peers = parseTailscaleStatusJson(json);
		assert.equal(peers.length, 1);
		assert.equal(peers[0].host, "100.64.0.10");
		assert.equal(peers[0].label, "gpu-rig");
		assert.equal(peers[0].source, "tailscale");
	});

	it("deduplicates own multi-homed addresses and same-label routes without dropping distinct remote boxes", () => {
		const sharedProbe = {
			ok: true,
			baseUrl: "http://example/v1",
			backend: "llamacpp" as const,
			models: [{ id: "qwen4", name: "qwen4", contextWindow: 65536, maxTokens: 16384, reasoning: true, input: ["text" as const], loaded: true }],
		};
		const ownIps = new Set(["127.0.0.1", "192.168.1.10"]);

		const deduped = deduplicateEndpoints(
			[
				// Same local machine via localhost + own LAN IP -> deduped to 127.0.0.1
				{ target: { host: "192.168.1.10", source: "extra", rank: 2 }, port: 8080, probe: sharedProbe },
				{ target: { host: "127.0.0.1", source: "localhost", rank: 0 }, port: 8080, probe: sharedProbe },
				// Distinct remote workstation running the exact same model on :8080 -> MUST BE KEPT
				{ target: { host: "192.168.1.50", label: "workstation", source: "lan", rank: 1 }, port: 8080, probe: sharedProbe },
				// Same workstation over Tailscale with matching label -> deduped to LAN route
				{ target: { host: "100.64.0.10", label: "workstation", source: "tailscale", rank: 3 }, port: 8080, probe: sharedProbe },
			],
			ownIps,
		);

		assert.equal(deduped.length, 2);
		assert.equal(deduped[0].target.host, "127.0.0.1");
		assert.equal(deduped[1].target.host, "192.168.1.50");
	});
});
