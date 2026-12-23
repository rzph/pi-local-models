import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "../src/exec.ts";
import { FileLock } from "../src/lock.ts";

describe("FileLock", () => {
	it("serializes concurrent operations and cleans up the lock file", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-lock-"));
		const lockPath = join(dir, "vram.lock");
		const lock = new FileLock(lockPath);
		const events: string[] = [];

		try {
			await Promise.all([
				lock.withLock(async () => {
					events.push("A:start");
					assert.equal(existsSync(lockPath), true);
					await sleep(60);
					events.push("A:end");
				}),
				lock.withLock(async () => {
					events.push("B:start");
					await sleep(20);
					events.push("B:end");
				}),
			]);

			assert.deepEqual(events, ["A:start", "A:end", "B:start", "B:end"]);
			assert.equal(existsSync(lockPath), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("recovers automatically from a stale lock left by a dead PID", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-stale-"));
		const lockPath = join(dir, "vram.lock");
		// Write a lock owned by a PID that cannot exist.
		writeFileSync(lockPath, JSON.stringify({ pid: 999_999_999, createdAt: Date.now() }));
		const lock = new FileLock(lockPath);

		try {
			const result = await lock.withLock(async () => "acquired", { timeoutMs: 2_000, pollMs: 20 });
			assert.equal(result, "acquired");
			assert.equal(existsSync(lockPath), false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("times out cleanly when lock is held by a live process", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-lm-timeout-"));
		const lockPath = join(dir, "vram.lock");
		// Simulate another live process holding the lock using our own live PID on a fresh FileLock instance.
		writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now(), label: "other" }));
		const lock = new FileLock(lockPath);

		try {
			await assert.rejects(
				() => lock.withLock(async () => "nope", { timeoutMs: 120, pollMs: 20, staleMs: 60_000 }),
				/Timed out waiting for VRAM lock/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
