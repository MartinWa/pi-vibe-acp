import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isRetryableAssistantError,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AuthContext,
  type Message,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AcpAbortError, AcpError, AcpTimeoutError } from "../extensions/lib/acp-client.js";
import { createVibeProvider, VIBE_API_ID } from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import { explainTurnError, VibeAcpError } from "../extensions/lib/vibe.js";
import { FAKE_AGENT } from "./helpers.js";

/**
 * Pi's auto-retry never sees an error object, a status code, or a class: it
 * reads the text of the failed assistant message and nothing else. Whatever
 * this extension writes into `errorMessage` is therefore the whole retry
 * decision, and these tests pin that decision per failure mode.
 *
 * Two rules:
 *  - before a `session/prompt` is sent, the message is the plain explanation and
 *    Pi's own classifier decides. Which way each shape falls is pinned below so
 *    a wording change cannot silently turn into a retry;
 *  - once the request is sent it may have reached the agent, which can write
 *    files or run commands without reporting anything first, so zero updates
 *    prove nothing. Such a turn is never replayable, and the message must say so
 *    in words Pi treats as final.
 */

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-retry-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Ask Pi, not a copy of Pi's pattern list, whether this failure gets replayed. */
function piWouldRetry(message: string): boolean {
  return isRetryableAssistantError({
    role: "assistant",
    content: [],
    stopReason: "error",
    errorMessage: message,
    timestamp: 0,
  } as unknown as AssistantMessage);
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function fakeModel(id = "fake-one"): Model<typeof VIBE_API_ID> {
  return modelFromDiscovery({ id, name: `Fake (${id})`, thinkingLevels: ["off", "low", "high"] });
}

function authCtx(vars: Record<string, string | undefined> = {}): AuthContext {
  return { env: async (name) => vars[name], fileExists: async () => false };
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

async function collectEvents(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function failedMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  assert.equal(last?.type, "error", `expected a failed turn, got ${last?.type}`);
  return (last as Extract<AssistantMessageEvent, { type: "error" }>).error;
}

const TRANSPORT_FAILURES = [
  new AcpError("agent exited before answering (code 3, signal none): fake agent exploded"),
  new AcpError("write to agent failed: write EPIPE"),
  new AcpError("agent sent an oversized frame; dropping the connection"),
  new AcpError("cannot send session/prompt: connection is closed"),
];

/**
 * What Pi does today with each failure explained before the prompt is accepted.
 *
 * This is a record, not an aspiration: the wording is what Pi reads, so a change
 * to either side shows up here as a changed classification.
 */
const BEFORE_DISPATCH: Array<{ name: string; error: Error; retried: boolean }> = [
  // A crash reads as a plain failure, so Pi leaves the retry to the user.
  { name: "agent crash", error: TRANSPORT_FAILURES[0]!, retried: false },
  // Pi's own classifier reads a bare socket code as transient.
  { name: "broken pipe", error: TRANSPORT_FAILURES[1]!, retried: true },
  { name: "oversized frame", error: TRANSPORT_FAILURES[2]!, retried: false },
  { name: "closed connection", error: TRANSPORT_FAILURES[3]!, retried: false },
  {
    name: "startup stall",
    error: new AcpTimeoutError("initialize", 30_000),
    retried: false,
  },
  {
    // The message points at `timeoutSeconds`, which Pi reads as a timeout.
    name: "silent prompt",
    error: new AcpTimeoutError("session/prompt", 900_000),
    retried: true,
  },
  {
    name: "hard deadline",
    error: new AcpTimeoutError("session/prompt", 7_200_000, "hard-cap"),
    retried: false,
  },
  {
    name: "rejected prompt",
    error: new AcpError("this model does not support the requested mode", -32602),
    retried: false,
  },
  { name: "missing binary", error: new AcpError("spawn vibe-acp ENOENT"), retried: false },
  { name: "missing sign-in", error: new AcpError("unauthorized: no api key (401)"), retried: false },
  { name: "caller abort", error: new AcpAbortError("session/prompt"), retried: false },
];

test("a failure before the prompt is sent keeps its own wording and classification", () => {
  for (const { name, error, retried } of BEFORE_DISPATCH) {
    const explained = explainTurnError(error, 0, { stage: "agent_thought_chunk", silentMs: 12_000 });
    assert.equal(
      piWouldRetry(explained.message),
      retried,
      `${name}: Pi's classification changed for "${explained.message}"`,
    );
    // The cause survives untouched: this is the message users already had.
    assert.ok(
      explained.message.includes(error.message),
      `${name}: cause dropped from "${explained.message}"`,
    );
    assert.doesNotMatch(explained.message, /not retried automatically/i);
  }
});

test("a failure after the prompt is sent is never retryable, even with zero updates", () => {
  // No stage and no silence: the request may have reached the agent, which then
  // said nothing — exactly the case where it may already have acted.
  for (const { name, error } of BEFORE_DISPATCH) {
    const explained = explainTurnError(error, 0, { dispatched: true });
    assert.equal(
      piWouldRetry(explained.message),
      false,
      `${name}: a dispatched turn must not be replayed: ${explained.message}`,
    );
    assert.match(explained.message, /not retried automatically/i);
    assert.match(explained.message, /may already have run its own tools/i);
  }
});

test("untrusted stage text cannot make a dispatched failure retryable", () => {
  // "503" is a word Pi retries on. The stage comes off the wire, so it must not
  // reach a message that is supposed to be final.
  const timeout = new AcpTimeoutError("session/prompt", 900_000);
  const explained = explainTurnError(timeout, 0, {
    dispatched: true,
    stage: "503",
    silentMs: 720_000,
  });
  assert.equal(piWouldRetry(explained.message), false, `must stay final: ${explained.message}`);
  assert.doesNotMatch(explained.message, /503/);
  // Only the elapsed silence is kept; the stage is not echoed anywhere.
  assert.match(explained.message, /after 12m without an update from the agent/i);
  assert.match(explained.message, /not retried automatically/i);
});

test("an already-explained error cannot bypass the replay guard", () => {
  // Inner layers explain their own failures, and one of those messages could
  // well read as transient. Re-wrapping must not let it past the guard.
  const inner = new VibeAcpError('vibe has no mode "503"; available: ask, auto');
  const explained = explainTurnError(inner, 0, { dispatched: true, silentMs: 1_000 });
  assert.equal(piWouldRetry(explained.message), false);
  assert.doesNotMatch(explained.message, /503/);
  assert.match(explained.message, /not retried automatically/i);

  // A harmless already-explained message still reads as itself, plus the reason
  // nothing was retried.
  const harmless = new VibeAcpError('vibe has no mode "fast"; available: ask, auto');
  const kept = explainTurnError(harmless, 0, { dispatched: true });
  assert.match(kept.message, /vibe has no mode "fast"/);
  assert.equal(piWouldRetry(kept.message), false);

  // Before dispatch the original error passes through untouched.
  const before = explainTurnError(harmless, 0);
  assert.equal(before, harmless);
});

test("a dispatched failure keeps a final cause and replaces a retryable one", () => {
  // A cause Pi does not retry can stay: the user still learns what broke.
  const crash = explainTurnError(TRANSPORT_FAILURES[0]!, 0, { dispatched: true });
  assert.match(crash.message, /agent exited before answering/);
  assert.equal(piWouldRetry(crash.message), false);

  // "EPIPE" is a word Pi retries, so it is dropped rather than forwarded.
  const pipe = explainTurnError(TRANSPORT_FAILURES[1]!, 0, { dispatched: true });
  assert.doesNotMatch(pipe.message, /EPIPE/);
  assert.equal(piWouldRetry(pipe.message), false);

  // An inactivity timeout keeps its silence report without its retry hint.
  const timeout = explainTurnError(new AcpTimeoutError("session/prompt", 900_000), 0, {
    dispatched: true,
    stage: "agent_thought_chunk",
    silentMs: 720_000,
  });
  assert.match(timeout.message, /after 12m without an update from the agent/);
  assert.doesNotMatch(timeout.message, /timeoutSeconds|stop the turn and retry/);
  assert.equal(piWouldRetry(timeout.message), false);
});

test("a post-dispatch drop with zero updates reaches Pi as final and is not replayed", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const reportPath = join(dir, "report.json");
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "exit-mid", "--report", reportPath],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  try {
    const events = await collectEvents(
      provider.streamSimple!(fakeModel(), transcript([userMessage("Clean up the build")])),
    );
    const failed = failedMessage(events);
    // The agent records every prompt it receives, so this proves the drop came
    // after it had accepted the turn.
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.prompts.length, 1, "the prompt was accepted before the drop");
    // Not one observable frame arrived before the connection died.
    assert.equal(
      events.filter((event) => event.type === "text_delta" || event.type === "thinking_delta").length,
      0,
    );
    assert.equal(
      piWouldRetry(failed.errorMessage!),
      false,
      "silence is not proof that the agent did nothing",
    );
    assert.match(failed.errorMessage!, /not retried automatically/i);
    // Nothing replayed it: the one dispatch above, and no warm session left to
    // resume on a later turn.
    assert.equal(pool.getStatus(dir), undefined);
  } finally {
    await pool.reset();
  }
}));

test("a post-dispatch drop after output or agent tool activity is final", withTempDir(async (dir) => {
  for (const behavior of ["exit-mid-after-output", "exit-mid-after-tool"] as const) {
    const pool = new VibeSessionPool();
    const reportPath = join(dir, `${behavior}.json`);
    const provider = createVibeProvider({
      pool,
      getCwd: () => dir,
      getSettings: () => ({ permission: "deny" }),
      args: [FAKE_AGENT, "--behavior", behavior, "--report", reportPath],
    });
    await provider.auth.apiKey!.resolve({
      ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
      signal: new AbortController().signal,
    });

    try {
      const events = await collectEvents(
        provider.streamSimple!(fakeModel(), transcript([userMessage("Clean up the build")])),
      );
      const failed = failedMessage(events);
      assert.equal(piWouldRetry(failed.errorMessage!), false, `${behavior}: must not be replayed`);
      assert.match(failed.errorMessage!, /not retried automatically/i);
      assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).prompts.length, 1);
      assert.equal(pool.getStatus(dir), undefined);
    } finally {
      await pool.reset();
    }
  }
}));

test("an inactivity timeout on a dispatched turn is final", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const reportPath = join(dir, "report.json");
  try {
    await assert.rejects(
      pool.runTurn({
        cwd: dir,
        messages: [userMessage("Clean up the build")],
        model: "fake-one",
        permission: "deny",
        command: process.execPath,
        args: [FAKE_AGENT, "--behavior", "hang", "--report", reportPath],
        // Bounded so a regression fails in seconds instead of sitting out the
        // real fifteen-minute turn deadline.
        timeoutMs: 300,
        abortGraceMs: 50,
      }),
      (error: Error) => {
        assert.match(error.message, /without an update from the agent/i);
        assert.match(error.message, /not retried automatically/i);
        assert.equal(
          piWouldRetry(error.message),
          false,
          "a silent dispatched turn may have acted before it went quiet",
        );
        return true;
      },
    );
    // The agent accepted the prompt and recorded it before going silent.
    assert.equal(JSON.parse(readFileSync(reportPath, "utf8")).prompts.length, 1);
    assert.equal(pool.getStatus(dir), undefined);
  } finally {
    await pool.reset();
  }
}));

test("an agent-rejected prompt is final", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "prompt-error"],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  try {
    const events = await collectEvents(
      provider.streamSimple!(fakeModel(), transcript([userMessage("Question")])),
    );
    const failed = failedMessage(events);
    assert.match(failed.errorMessage!, /does not support the requested mode/);
    assert.equal(piWouldRetry(failed.errorMessage!), false, "asking again cannot change a 4xx answer");
  } finally {
    await pool.reset();
  }
}));

test("a warm session that fails after output is dropped, not resumed", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const pool = new VibeSessionPool();
  const spawnCount = () =>
    readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;
  // The same agent answers the first turn and drops the connection on the
  // second, so the failure lands on a warm session that already replied.
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [
      FAKE_AGENT,
      "--behavior",
      "normal",
      "--exit-on-turn",
      "2",
      "--report",
      join(dir, "report.json"),
      "--spawn-log",
      spawnLog,
    ],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel();
  const firstTurn: Message[] = [userMessage("First question")];
  try {
    const first = await collectEvents(provider.streamSimple!(model, transcript(firstTurn)));
    const answer = (first.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>).message;
    assert.ok(pool.getStatus(dir), "the first turn leaves a warm session");

    const failed = failedMessage(
      await collectEvents(
        provider.streamSimple!(model, transcript([...firstTurn, answer, userMessage("Second question")])),
      ),
    );
    assert.equal(spawnCount(), 1, "the failing turn reused the warm agent instead of starting over");
    assert.equal(piWouldRetry(failed.errorMessage!), false, "a replay would redo the warm turn's work");
    assert.equal(pool.getStatus(dir), undefined, "the failed warm session is gone, not resumable");
  } finally {
    await pool.reset();
  }
}));

test("a failed session is replaced, never silently re-prompted", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    messages: [userMessage("Do the thing")] as Message[],
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
  };
  const spawnCount = () =>
    readFileSync(spawnLog, "utf8").trim().split("\n").filter(Boolean).length;

  try {
    await assert.rejects(
      pool.runTurn({
        ...spec,
        args: [
          FAKE_AGENT,
          "--behavior",
          "exit-mid-after-output",
          "--report",
          join(dir, "first.json"),
          "--spawn-log",
          spawnLog,
        ],
      }),
      /not retried automatically/,
    );
    assert.equal(pool.getStatus(dir), undefined, "the failed session must not stay warm");
    assert.equal(spawnCount(), 1);
    // The dead agent was asked exactly once: the failure did not re-dispatch.
    assert.equal(JSON.parse(readFileSync(join(dir, "first.json"), "utf8")).prompts.length, 1);

    // A caller that asks again gets a fresh agent and a cold prompt: the turn is
    // replayed because someone asked, not because a failure retried it.
    const result = await pool.runTurn({
      ...spec,
      args: [
        FAKE_AGENT,
        "--behavior",
        "normal",
        "--report",
        join(dir, "second.json"),
        "--spawn-log",
        spawnLog,
      ],
    });
    assert.equal(spawnCount(), 2, "the replacement agent was a new process");
    assert.equal(result.reusedSession, false);
    // The agent writes its report on the way out, so let the pool close it first.
    await pool.reset();
    const second = JSON.parse(readFileSync(join(dir, "second.json"), "utf8"));
    assert.equal(second.prompts.length, 1);
    assert.match(second.prompts[0], /Do the thing/);
  } finally {
    await pool.reset();
  }
}));
