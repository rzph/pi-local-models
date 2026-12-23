import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expandPath, parseConfigObject } from "../src/config.ts";

describe("config", () => {
	it("expands tilde and $HOME cleanly", () => {
		assert.equal(expandPath("~/models/test", "/home/alice"), "/home/alice/models/test");
		assert.equal(expandPath("~", "/home/alice"), "/home/alice");
		assert.equal(expandPath("$HOME/bin/run.sh", "/home/alice"), "/home/alice/bin/run.sh");
		assert.equal(expandPath("${HOME}/bin/run.sh", "/home/alice"), "/home/alice/bin/run.sh");
	});

	it("enables discovery by default in zero-config mode and disables it when servers are configured", () => {
		const empty = parseConfigObject({}, { agentDir: "/tmp/agent", home: "/tmp/home" });
		assert.equal(empty.discovery.enabled, true);
		assert.equal(empty.autoselect.enabled, true);
		assert.deepEqual(empty.autoselect.onReasons, ["startup", "new"]);

		const configured = parseConfigObject(
			{
				servers: [
					{ id: "s1", provider: "local", adapter: "http", baseUrl: "http://127.0.0.1:8080/v1" },
				],
			},
			{ agentDir: "/tmp/agent", home: "/tmp/home" },
		);
		assert.equal(configured.discovery.enabled, false);
		assert.equal(configured.servers.length, 1);
	});

	it("validates both example configs, JSON schema, and setup skill metadata", () => {
		const example1 = JSON.parse(
			readFileSync(resolve(import.meta.dirname, "../examples/strata-dory-8gb.json"), "utf8"),
		);
		const cfg1 = parseConfigObject(example1, { agentDir: "/home/alice/.pi/agent", home: "/home/alice" });
		assert.equal(cfg1.servers.length, 2);
		assert.equal(cfg1.servers[0].id, "strata");
		assert.equal(cfg1.servers[0].adapter, "strata-runtime");
		assert.equal(cfg1.servers[0].vramGroup, "gpu0");
		assert.equal(cfg1.servers[0].exclusive, true);
		assert.equal(cfg1.servers[1].id, "dory");
		assert.equal(cfg1.servers[1].adapter, "command");
		assert.equal(cfg1.servers[1].commands?.start[0], "/home/alice/llama.cpp-dory/dory-server.sh");

		const example2 = JSON.parse(
			readFileSync(resolve(import.meta.dirname, "../examples/llamacpp-vllm-exclusive.json"), "utf8"),
		);
		const cfg2 = parseConfigObject(example2, { agentDir: "/home/alice/.pi/agent", home: "/home/alice" });
		assert.equal(cfg2.servers.length, 3);
		assert.equal(cfg2.servers[0].start?.command, "llama-server");
		assert.equal(cfg2.servers[2].adapter, "http");

		const schema = JSON.parse(
			readFileSync(resolve(import.meta.dirname, "../schemas/local-models.schema.json"), "utf8"),
		);
		assert.equal(schema.type, "object");
		assert.ok(schema.$defs?.server);

		const skill = readFileSync(
			resolve(import.meta.dirname, "../skills/setup-local-models/SKILL.md"),
			"utf8",
		);
		assert.match(skill, /^---\n[\s\S]*name:\s*setup-local-models[\s\S]*description:/);
	});

	it("rejects invalid server configs and duplicate ids", () => {
		assert.throws(
			() =>
				parseConfigObject({
					servers: [{ id: "bad", provider: "p", adapter: "command" }],
				}),
			/requires either "commands" or "start"/,
		);
		assert.throws(
			() =>
				parseConfigObject({
					servers: [
						{ id: "dup", provider: "p1", adapter: "http", baseUrl: "http://127.0.0.1:8080" },
						{ id: "dup", provider: "p2", adapter: "http", baseUrl: "http://127.0.0.1:8081" },
					],
				}),
			/Duplicate server id/,
		);
	});
});
