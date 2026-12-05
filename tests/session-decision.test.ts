import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import {
  describeSessionDecision,
  VibeSessionPool,
  type VibeProviderTurnOptions,
} from "../extensions/lib/provider-session.js";
import { FAKE_AGENT } from "./helpers.js";

const REPORT = "report.json";
/** Planted in an agent failure: output shown to a user must never carry it. */
const SENTINEL = "SENTINEL-AGENT-ERROR-MUST-NOT-BE-SHOWN";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-decision-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function systemMessage(text: string): Message {
  return { role: "system", content: text, timestamp: Date.now() };
}

function reply(text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AssistantMessage;
}

/** How many agents a workspace has spawned, so a rebuild is observable. */
function spawnCount(path: string): number {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** Options for one turn against the scripted agent, with a report in `dir`. */
function turnOptions(
  dir: string,
  messages: Message[],
  extra: Partial<VibeProviderTurnOptions> = {},
): VibeProviderTurnOptions {
  return {
    cwd: dir,
    messages,
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", join(dir, REPORT)],
    ...extra,
  };
}

/**
 * Run one turn and commit its sync state, the way the provider does once the
 * reply lands in Pi's transcript.
 */
async function runTurn(
  pool: VibeSessionPool,
  options: VibeProviderTurnOptions,
): Promise<{ text: string; answer: AssistantMessage }> {
  const result = await pool.runTurn(options);
  const answer = reply(result.text);
  result.commitSync(answer);
  return { text: result.text, answer };
}

test("the first turn reports a cold start and the next reports reuse", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    const system = systemMessage("Stay brief.");
    const first: Message[] = [system, userMessage("First question")];
    const turn1 = await runTurn(pool, turnOptions(dir, first));

    const cold = pool.getLastDecision(dir);
    assert.equal(cold?.reason, "cold-start");
    assert.equal(cold?.reused, false);
    assert.equal(cold?.sessionId, pool.getStatus(dir)?.sessionId);
    assert.match(cold?.detail ?? "", /no warm session for this workspace/);

    const second: Message[] = [...first, turn1.answer, userMessage("Second question")];
    await runTurn(pool, turnOptions(dir, second));

    const warm = pool.getLastDecision(dir);
    assert.equal(warm?.reason, "reused");
    assert.equal(warm?.reused, true);
    assert.match(warm?.detail ?? "", /only the delta was sent/);
    // A reuse costs no handshake, so it must not read as a rebuild.
    assert.doesNotMatch(describeSessionDecision(warm!), /rebuilt/);
  } finally {
    await pool.reset();
  }
}));

test("a failed rebuild replaces the previous decision without exposing the launch error", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    await runTurn(pool, turnOptions(dir, [userMessage("First question")]));
    const prior = pool.getLastDecision(dir);
    const missingCommand = join(dir, SENTINEL);

    await assert.rejects(pool.runTurn(turnOptions(dir, [userMessage("Different conversation")], {
      command: missingCommand,
      capabilities: { fs: { writeTextFile: true } },
    })));

    const failed = pool.getLastDecision(dir);
    assert.notDeepEqual(failed, prior);
    assert.equal(failed?.reason, "open-failed");
    assert.equal(failed?.sessionId, undefined);
    assert.match(describeSessionDecision(failed!), /^open failed · could not open a new ACP session/);
    assert.ok(!JSON.stringify(failed).includes(SENTINEL));
  } finally {
    await pool.reset();
  }
}));

test("a prewarmed agent is adopted, not reported as a reuse or a rebuild", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    const system = systemMessage("Stay brief.");
    await pool.prewarm(turnOptions(dir, []));

    await runTurn(pool, turnOptions(dir, [system, userMessage("First question")]));

    const decision = pool.getLastDecision(dir);
    // The agent was open but had never been prompted: there is no conversation
    // to continue, and no handshake to pay either.
    assert.equal(decision?.reason, "adopted");
    assert.equal(decision?.reused, false);
    assert.match(describeSessionDecision(decision!), /^adopted · /);
  } finally {
    await pool.reset();
  }
}));

test("an edited earlier message rebuilds and says the transcript diverged", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    const spawnLog = join(dir, "spawns.log");
    const args = [...turnOptions(dir, []).args!, "--spawn-log", spawnLog];
    const system = systemMessage("Stay brief.");
    const first: Message[] = [system, userMessage("First question")];
    const turn1 = await runTurn(pool, turnOptions(dir, first, { args }));

    // Pi's transcript was rewound and rewritten, so the delta no longer extends
    // what the agent already has and reusing it would answer the wrong history.
    await runTurn(
      pool,
      turnOptions(dir, [system, userMessage("First question, edited"), turn1.answer, userMessage("Second")], {
        args,
      }),
    );

    const decision = pool.getLastDecision(dir);
    assert.equal(decision?.reason, "transcript-divergence");
    assert.match(decision?.detail ?? "", /an earlier message changed/);
    assert.equal(spawnCount(spawnLog), 2, "the turn reused a session it should have rebuilt");
  } finally {
    await pool.reset();
  }
}));

test("a retried reply rebuilds and names the reply, not the transcript", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    const system = systemMessage("Stay brief.");
    const first: Message[] = [system, userMessage("First question")];
    await runTurn(pool, turnOptions(dir, first));

    // A retry replaced the stored reply: same inputs, different assistant turn.
    await runTurn(
      pool,
      turnOptions(dir, [system, userMessage("First question"), reply("a different reply"), userMessage("Second")]),
    );

    const decision = pool.getLastDecision(dir);
    assert.equal(decision?.reason, "transcript-divergence");
    assert.match(decision?.detail ?? "", /the last reply changed \(edited or retried\)/);
  } finally {
    await pool.reset();
  }
}));

test("changing Pi's client tools rebuilds, and the reason names no fingerprint", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    const system = systemMessage("Stay brief.");
    const first: Message[] = [system, userMessage("First question")];
    const turn1 = await runTurn(pool, turnOptions(dir, first));

    await runTurn(
      pool,
      turnOptions(dir, [...first, turn1.answer, userMessage("Second")], {
        capabilities: { fs: { writeTextFile: true }, terminal: false },
      }),
    );

    const decision = pool.getLastDecision(dir);
    assert.equal(decision?.reason, "capabilities-changed");
    const line = describeSessionDecision(decision!);
    assert.match(line, /Pi's client tools changed/);
    // The capability fingerprint is diagnostic state, not something to print:
    // it would outlive the branch that owns capability negotiation.
    assert.doesNotMatch(line, /write|terminal|→/);
  } finally {
    await pool.reset();
  }
}));

test("a timed-out prompt is why the next turn has to start cold", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    await assert.rejects(
      pool.runTurn(
        turnOptions(dir, [systemMessage("Stay brief."), userMessage("Do it")], {
          args: [FAKE_AGENT, "--behavior", "hang", "--report", join(dir, REPORT)],
          timeoutMs: 300,
          abortGraceMs: 50,
        }),
      ),
    );

    const timedOut = pool.getLastDecision(dir);
    assert.equal(timedOut?.dropped, "timeout");
    assert.match(describeSessionDecision(timedOut!), /then closed after its prompt timed out/);

    // The closed session cannot be reused, and the rebuild says why it is gone.
    await runTurn(pool, turnOptions(dir, [userMessage("Try again")]));
    const rebuilt = pool.getLastDecision(dir);
    assert.equal(rebuilt?.reason, "cold-start");
    assert.match(rebuilt?.detail ?? "", /the previous one closed after its prompt timed out/);
  } finally {
    await pool.reset();
  }
}));

test("a cancelled turn is reported as the reason its session went away", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const abort = new AbortController();
  try {
    const turn = pool.runTurn(
      turnOptions(dir, [userMessage("Slow task")], {
        args: [FAKE_AGENT, "--behavior", "slow", "--report", join(dir, REPORT)],
        abortGraceMs: 50,
        timeoutMs: 2_000,
        signal: abort.signal,
        // A text update proves this is a mid-prompt cancel, not a startup cancel.
        onTextDelta: () => abort.abort(),
      }),
    );
    const result = await turn;

    assert.equal(result.cancelled, true);
    assert.equal(pool.getStatus(dir), undefined);
    assert.equal(pool.getLastDecision(dir)?.dropped, "cancelled");
  } finally {
    await pool.reset();
  }
}));

test("an agent error is not retained in the decision it caused", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    await assert.rejects(
      pool.runTurn(
        turnOptions(dir, [userMessage("Do it")], {
          args: [
            FAKE_AGENT,
            "--behavior",
            "exit-mid",
            "--report",
            join(dir, REPORT),
            "--error-sentinel",
            SENTINEL,
          ],
        }),
      ),
      (error: unknown) => {
        // The sentinel really is in the failure the user is shown for the turn.
        assert.match((error as Error).message, new RegExp(SENTINEL));
        return true;
      },
    );

    const decision = pool.getLastDecision(dir);
    assert.equal(decision?.dropped, "error");
    // Not retained at all: the decision is a reason, not a copy of the failure.
    assert.doesNotMatch(JSON.stringify(decision), new RegExp(SENTINEL));
    assert.match(describeSessionDecision(decision!), /then closed after a turn failed/);
  } finally {
    await pool.reset();
  }
}));

test("describeSessionDecision states the reason, its age, and any close", () => {
  const base = { reused: false, sessionId: "sess-1", dropped: undefined };
  assert.equal(
    describeSessionDecision(
      { ...base, reason: "reused", reused: true, detail: "the transcript continued the warm session", at: 1_000 },
      7_200,
    ),
    "reused · the transcript continued the warm session · 6.2s ago",
  );
  assert.equal(
    describeSessionDecision(
      {
        ...base,
        reason: "cold-start",
        detail: "no warm session: the previous one closed after its prompt timed out",
        at: 5_000,
        dropped: "timeout",
      },
      8_000,
    ),
    "rebuilt · no warm session: the previous one closed after its prompt timed out · " +
      "3s ago · then closed after its prompt timed out",
  );
  assert.equal(
    describeSessionDecision(
      { ...base, reason: "adopted", detail: "adopted the prewarmed agent before its first prompt", at: 0 },
      0,
    ),
    "adopted · adopted the prewarmed agent before its first prompt · 0ms ago",
  );
  assert.equal(
    describeSessionDecision(
      { ...base, reason: "abandoned-prompt", detail: "the parked turn was cancelled", at: 0 },
      90_000,
    ),
    "rebuilt · the parked turn was cancelled · 1m30s ago",
  );
});

/** An executable ACP agent the `/vibe` handler can spawn knowing no argv. */
function writeAgentShim(dir: string, ...extra: string[]): string {
  const shim = join(dir, "vibe-acp");
  writeFileSync(
    shim,
    `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGENT}" --report "${join(dir, REPORT)}" ` +
      `${extra.map((arg) => `"${arg}"`).join(" ")} "$@"\n`,
  );
  chmodSync(shim, 0o755);
  return shim;
}

interface ExtensionHarness {
  /** Resolve provider auth against a binary, as the host does on selection. */
  useBinary: (bin: string, env?: Record<string, string>) => Promise<void>;
  stream: (messages: Message[]) => Promise<AssistantMessageEvent>;
  command: (args: string) => Promise<void>;
  shutdown: () => Promise<void>;
  notifications: string[];
}

/** Wire the extension to a temp workspace with no UI, capturing its output. */
async function startExtension(dir: string): Promise<ExtensionHarness> {
  const notifications: string[] = [];
  const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  let provider: { auth: { apiKey: { resolve: (args: unknown) => Promise<unknown> } }; streamSimple?: Function } | undefined;
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;

  const host = {
    on: ((name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => {
      hooks.set(name, fn);
      return () => undefined;
    }) as unknown as ExtensionAPI["on"],
    registerProvider: ((value: typeof provider) => {
      provider = value;
    }) as unknown as ExtensionAPI["registerProvider"],
    registerTool: (() => undefined) as unknown as ExtensionAPI["registerTool"],
    registerCommand: ((_name: string, definition: { handler: typeof handler }) => {
      handler = definition.handler;
    }) as unknown as ExtensionAPI["registerCommand"],
  };
  extension(host as unknown as ExtensionAPI);

  const ui = {
    notify: (text: string) => notifications.push(text),
    confirm: async () => false,
    select: async () => undefined,
    setStatus: () => undefined,
  };
  const ctx = { cwd: dir, hasUI: false, ui };
  await hooks.get("session_start")?.({}, ctx);

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake One",
    thinkingLevels: ["off", "low", "high"],
  });

  return {
    notifications,
    async useBinary(bin, env = {}) {
      await provider!.auth.apiKey.resolve({
        ctx: {
          env: async (name: string) => (name === "VIBE_ACP_BIN" ? bin : env[name]),
          fileExists: async () => false,
        },
        signal: new AbortController().signal,
      });
    },
    async stream(messages) {
      const stream = provider!.streamSimple!(model, { messages } as TranscriptContext);
      let last: AssistantMessageEvent | undefined;
      for await (const event of stream) last = event;
      assert.ok(last, "the turn produced no events");
      return last!;
    },
    async command(args) {
      assert.ok(handler, "the /vibe command was registered");
      await handler!(args, ctx);
    },
    async shutdown() {
      await hooks.get("session_shutdown")?.({}, ctx);
    },
  };
}

/** Run a test body with `VIBE_ACP_BIN` set, restoring it afterwards. */
async function withBin<T>(bin: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.VIBE_ACP_BIN;
  process.env.VIBE_ACP_BIN = bin;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.VIBE_ACP_BIN;
    else process.env.VIBE_ACP_BIN = previous;
  }
}

test(
  "/vibe names why the last turn reused its session without quoting prompts or env",
  { skip: process.platform === "win32" ? "needs an executable shim" : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(dir, "--behavior", "provider-multi");
    const secret = "sk-live-must-not-be-printed";
    const prompt = "PROMPT-TEXT-MUST-NOT-BE-LOGGED";

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim, { MISTRAL_API_KEY: secret });
      try {
        const messages: Message[] = [userMessage(prompt)];
        const first = await app.stream(messages);
        assert.equal(first.type, "done");
        const answer = (first as Extract<AssistantMessageEvent, { type: "done" }>).message;
        await app.stream([...messages, answer, userMessage("Second question")]);

        await app.command("");

        const report = app.notifications.join("\n");
        assert.match(report, /last turn: reused · the transcript continued the warm session/);
        assert.match(report, /warm session: /);
        // `/vibe` output gets pasted into bug reports: no prompts, no keys.
        assert.doesNotMatch(report, new RegExp(prompt));
        assert.doesNotMatch(report, /Second question/);
        assert.doesNotMatch(report, new RegExp(secret));
      } finally {
        await app.shutdown();
      }
    });
  }),
);

test(
  "/vibe reports a failed turn without repeating the agent's error text",
  { skip: process.platform === "win32" ? "needs an executable shim" : false },
  withTempDir(async (dir) => {
    const shim = writeAgentShim(dir, "--behavior", "exit-mid", "--error-sentinel", SENTINEL);

    await withBin(shim, async () => {
      const app = await startExtension(dir);
      await app.useBinary(shim);
      try {
        const last = await app.stream([userMessage("Do it")]);
        assert.equal(last.type, "error");
        // The agent's failure text reaches Pi for the turn itself...
        assert.match((last as { error: { errorMessage: string } }).error.errorMessage, new RegExp(SENTINEL));

        await app.command("");

        const report = app.notifications.join("\n");
        // ...but `/vibe` reports the fixed reason and nothing derived from it.
        assert.match(report, /last turn: rebuilt · no warm session for this workspace/);
        assert.match(report, /then closed after a turn failed/);
        assert.doesNotMatch(report, new RegExp(SENTINEL));
        assert.doesNotMatch(report, /exploded/);
      } finally {
        await app.shutdown();
      }
    });
  }),
);
