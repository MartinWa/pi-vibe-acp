import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { MODEL } from "./fixtures/pi-context-extension.ts";

const piCli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));
const extension = fileURLToPath(new URL("./fixtures/pi-context-extension.ts", import.meta.url));

interface PiEvent {
  type: string;
  reason?: string;
  message?: AssistantMessage | { role: string };
}

test("Pi does not compact when ACP model-call spend exceeds a healthy context", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-context-"));
  try {
    const state = join(dir, "state");
    const sessions = join(dir, "sessions");
    mkdirSync(state);
    mkdirSync(sessions);
    // Give Pi a valid cut point, so absence of compaction can't be explained
    // by a fixture that was too short to compact.
    const setCompaction = (enabled: boolean) => writeFileSync(join(state, "settings.json"), JSON.stringify({
      compaction: { enabled, reserveTokens: 16_384, keepRecentTokens: 64 },
    }));
    setCompaction(true);
    const run = (...args: string[]): PiEvent[] => {
      const processResult = spawnSync(process.execPath, [
        piCli, "--no-extensions", "-e", extension, "--model", `vibe/${MODEL}`,
        "--thinking", "low", "--session-dir", sessions, "--mode", "json", "-p", ...args,
      ], {
        cwd: dir,
        env: { ...process.env, PI_CODING_AGENT_DIR: state, VIBE_ACP_BIN: process.execPath },
        encoding: "utf8",
        timeout: 20_000,
      });
      if (processResult.error) throw processResult.error;
      assert.equal(processResult.status, 0, processResult.stderr);
      return processResult.stdout.trim().split("\n").map((line) => JSON.parse(line) as PiEvent);
    };
    const assertHealthy = (events: PiEvent[]) => {
      const reply = events.find((e) => e.type === "message_end" && e.message?.role === "assistant")?.message as AssistantMessage | undefined;
      assert.equal(reply?.stopReason, "stop", reply?.errorMessage);
      assert.equal(reply.usage.totalTokens, 32_000);
      assert.deepEqual(events.filter((e) => e.type === "compaction_start").map((e) => e.reason), []);
    };
    assertHealthy(run("Seed fixture content. ".repeat(100)));
    const session = readdirSync(sessions).find((name) => name.endsWith(".jsonl"));
    assert.ok(session);
    const sessionPath = join(sessions, session);
    const legacyPath = join(dir, "legacy.jsonl");
    // Reproduce the old saved fields in a disposable copy, not in the live test session.
    const legacy = readFileSync(sessionPath, "utf8").trimEnd().split("\n").map((line) => {
      const entry = JSON.parse(line);
      if (entry.type === "message" && entry.message.role === "assistant") {
        Object.assign(entry.message.usage, {
          input: 1_302_686, output: 8_160, cacheRead: 1_288_576, totalTokens: 1_310_846,
        });
      }
      return JSON.stringify(entry);
    });
    writeFileSync(legacyPath, `${legacy.join("\n")}\n`);
    assertHealthy(run("--session", sessionPath, "Follow-up fixture."));

    setCompaction(false);
    assertHealthy(run("--session", legacyPath, "Replace the old context reading."));
    setCompaction(true);
    assertHealthy(run("--session", legacyPath, "Follow-up with compaction enabled."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
