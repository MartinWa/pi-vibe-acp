import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  getSupportedThinkingLevels,
  type AssistantMessageEvent,
  type AuthContext,
  type Message,
  type Model,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateTokens } from "@earendil-works/pi-coding-agent";
import { createVibeProvider, VIBE_API_ID, VIBE_PROVIDER_ID } from "../extensions/lib/provider.js";
import {
  buildThinkingLevelMap,
  discoverVibeModels,
  isVibeAcpAvailable,
  modelFromDiscovery,
} from "../extensions/lib/provider-models.js";
import {
  fingerprintMessages,
  renderColdPrompt,
  renderDeltaPrompt,
  describeLaunch,
  VibeSessionPool,
} from "../extensions/lib/provider-session.js";
import { reconcileTurnUsage, subtractUsage } from "../extensions/lib/vibe.js";
import { delay, FAKE_AGENT, waitFor } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-provider-test-"));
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

function fakeModel(id = "fake-one"): Model<typeof VIBE_API_ID> {
  return modelFromDiscovery({
    id,
    name: `Fake (${id})`,
    thinkingLevels: ["off", "low", "high"],
  });
}

function authCtx(vars: Record<string, string | undefined> = {}): AuthContext {
  return {
    env: async (name) => vars[name],
    fileExists: async () => false,
  };
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

function textOf(events: AssistantMessageEvent[]): string {
  const last = events.at(-1);
  assert.equal(last?.type, "done");
  const message = (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

async function collectEvents(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

test("buildThinkingLevelMap marks unsupported levels null so Pi only offers advertised ones", () => {
  const large = modelFromDiscovery({
    id: "mistral-large-4-0",
    name: "Mistral Large 4",
    thinkingLevels: ["low", "medium", "high"],
  });
  assert.deepEqual(getSupportedThinkingLevels(large), ["low", "medium", "high"]);

  const medium = modelFromDiscovery({
    id: "mistral-medium-latest",
    name: "Mistral Medium",
    thinkingLevels: ["off", "high"],
  });
  assert.deepEqual(getSupportedThinkingLevels(medium), ["off", "high"]);

  const noThinking = modelFromDiscovery({
    id: "plain",
    name: "Plain",
    thinkingLevels: ["off"],
  });
  assert.equal(noThinking.reasoning, false);
  assert.equal(buildThinkingLevelMap(["off"]), undefined);
  assert.deepEqual(getSupportedThinkingLevels(noThinking), ["off"]);
});

test("isVibeAcpAvailable detects an executable binary and rejects missing ones", () => {
  assert.equal(isVibeAcpAvailable(process.execPath), true);
  assert.equal(isVibeAcpAvailable("/definitely/missing/vibe-acp-binary"), false);
});

test("discoverVibeModels queries models and per-model thinking levels over ACP", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const models = await discoverVibeModels({
    cwd: dir,
    command: process.execPath,
    args: [FAKE_AGENT, "--report", reportPath],
  });

  assert.equal(models.length, 2);
  assert.deepEqual(models.map((m) => m.id), ["fake-one", "fake-two"]);
  assert.equal(models[0].provider, VIBE_PROVIDER_ID);
  assert.equal(models[0].api, VIBE_API_ID);
  assert.deepEqual(getSupportedThinkingLevels(models[0]), ["off", "low", "high"]);

  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.closeSession, true);
  // fake-one is already current on session/new: switch to fake-two to probe thinking,
  // then restore fake-one so ~/.vibe/config.toml is left untouched.
  assert.deepEqual(report.configOptions, [
    { configId: "model", value: "fake-two" },
    { configId: "model", value: "fake-one" },
  ]);
}));

for (const [behavior, secondaryWindow] of [
  ["discovery-window", 202_144],
  ["discovery-window-invalid", 256_000],
  ["discovery-window-mismatch", 256_000],
] as const) {
  test(`${behavior}: discover context windows without prompting`, withTempDir(async (dir) => {
    const reportPath = join(dir, "report.json");
    const models = await discoverVibeModels({
      cwd: dir,
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", behavior, "--report", reportPath],
    });
    assert.deepEqual(models.map(({ id, contextWindow }) => [id, contextWindow]), [
      ["fake-one", 400_000], ["fake-two", secondaryWindow],
    ]);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.prompts, []);
    assert.deepEqual(report.configOptions.map(({ value }: { value: string }) => value), ["fake-two", "fake-one"]);
    assert.equal(report.methods.filter((method: string) => method === "session/close").length, 2);
  }));
}

test("reconciles a per-turn prompt result with session-cumulative counters", () => {
  const baseline = { inputTokens: 8_100, outputTokens: 3, totalTokens: 8_103, cachedReadTokens: 7_000 };
  const cumulative = { inputTokens: 16_200, outputTokens: 6, totalTokens: 16_206, cachedReadTokens: 14_000 };
  const perTurn = { inputTokens: 8_100, outputTokens: 3, totalTokens: 8_103, cachedReadTokens: 7_000 };

  // vibe-acp 3.2.x: the result is this turn, the counters are the session. The
  // counters win for the cumulative figure and the result stays the delta —
  // merging the two reported zero new tokens from the second turn on.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, perTurn), { cumulative, perTurn });

  // No newer counters arrived, so the delta is folded onto the baseline.
  assert.deepEqual(reconcileTurnUsage(baseline, baseline, perTurn), { cumulative, perTurn });

  // vibe-acp 3.1.x echoed the session totals; they are only usable as a delta.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, cumulative), { cumulative, perTurn });

  // No prompt result at all: the counters still carry the turn.
  assert.deepEqual(reconcileTurnUsage(baseline, cumulative, undefined), { cumulative, perTurn });

  // A first turn has nothing to subtract and both shapes coincide.
  assert.deepEqual(reconcileTurnUsage(undefined, cumulative, cumulative), {
    cumulative,
    perTurn: cumulative,
  });
  assert.deepEqual(reconcileTurnUsage(undefined, cumulative, perTurn), { cumulative, perTurn });

  // A turn that spent nothing reports nothing rather than zeros.
  assert.deepEqual(reconcileTurnUsage(baseline, baseline, undefined), {
    cumulative: baseline,
    perTurn: undefined,
  });
});

test("subtractUsage computes per-turn token deltas from session-cumulative counts", () => {
  const first = subtractUsage(
    { inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 10 },
    undefined,
  );
  assert.deepEqual(first, { inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 10 });

  const second = subtractUsage(
    { inputTokens: 240, outputTokens: 60, totalTokens: 300, cachedReadTokens: 30 },
    { inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 10 },
  );
  assert.deepEqual(second, { inputTokens: 140, outputTokens: 35, totalTokens: 175, cachedReadTokens: 20 });
});

test("prompt renderers format cold transcripts and keep single-user deltas clean", () => {
  const cold = renderColdPrompt("Be concise.", [userMessage("Hello")]);
  assert.match(cold, /<system_instructions>\nBe concise\.\n<\/system_instructions>/);
  assert.match(cold, /Hello$/);

  const delta = renderDeltaPrompt([userMessage("Follow up")]);
  assert.equal(delta, "Follow up");

  const fp1 = fingerprintMessages([userMessage("a")]);
  const fp2 = fingerprintMessages([userMessage("b")]);
  assert.notEqual(fp1, fp2);
});

for (const behavior of ["provider-context", "provider-no-context", "provider-estimated-fit"]) {
  test(`${behavior}: Pi context does not count repeated model calls`, withTempDir(async (dir) => {
    const pool = new VibeSessionPool();
    try {
      const provider = createVibeProvider({
        pool,
        getCwd: () => dir,
        getSettings: () => ({ permission: "deny" }),
        args: [FAKE_AGENT, "--behavior", behavior],
      });
      await provider.auth.apiKey!.resolve({
        ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
        signal: new AbortController().signal,
      });
      const estimateFits = behavior === "provider-estimated-fit";
      const messages = [userMessage(estimateFits ? "x".repeat(800) : "A tiny prompt")];
      const events = await collectEvents(provider.streamSimple!(fakeModel(), transcript(messages)));
      const done = events.at(-1);
      assert.equal(done?.type, "done");
      const { message } = done;
      const expected = behavior === "provider-context"
        ? 32_000
        : [...messages, message].reduce((sum, entry) => sum + estimateTokens(entry), 0);
      if (estimateFits) assert.ok(expected > 125); // The entire spend fits the estimate.
      assert.equal(calculateContextTokens(message.usage), expected);
      assert.equal(message.usage.input + message.usage.output, expected);
      assert.equal(message.usage.cacheRead, 0);
      assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
        totalTokens: estimateFits ? 125 : 1_310_846,
        inputTokens: estimateFits ? 100 : 1_302_686,
        cachedReadTokens: estimateFits ? 10 : 1_288_576,
        outputTokens: estimateFits ? 25 : 8_160,
      });
    } finally {
      await pool.reset();
    }
  }));
}

test("provider streams thinking, text, status, and reuses warm session with delta usage", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const statuses: Array<string | undefined> = [];

  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: {
      hasUI: () => false,
      setStatus: (_key, text) => statuses.push(text),
    },
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", reportPath],
  });

  // Resolve provider env so VIBE_ACP_BIN points to node.
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel("fake-one");
  const turn1Messages: Message[] = [systemMessage("Stay brief."), userMessage("First question")];
  const stream1 = provider.streamSimple!(model, transcript(turn1Messages), { reasoning: "high" });
  const events1 = await collectEvents(stream1);

  const done1 = events1.at(-1);
  assert.equal(done1?.type, "done");
  const msg1 = (done1 as Extract<AssistantMessageEvent, { type: "done" }>).message;
  assert.equal(msg1.stopReason, "stop");
  assert.equal(msg1.content[0]?.type, "thinking");
  assert.equal(msg1.content[1]?.type, "text");
  assert.match((msg1.content[1] as { text: string }).text, /reply 1:/);
  assert.equal(msg1.usage.input + msg1.usage.output, 100);
  assert.equal(msg1.usage.cacheRead, 0);
  assert.equal(msg1.usage.totalTokens, 100);
  assert.ok(statuses.some((s) => s?.includes("read: file-1.ts")));
  assert.equal(statuses.at(-1), undefined);

  // Turn 2 continues the same transcript: should reuse the warm session and send only the delta!
  const turn2Messages: Message[] = [...turn1Messages, msg1, userMessage("Second question")];
  const stream2 = provider.streamSimple!(model, transcript(turn2Messages), { reasoning: "high" });
  const events2 = await collectEvents(stream2);

  const done2 = events2.at(-1);
  assert.equal(done2?.type, "done");
  const msg2 = (done2 as Extract<AssistantMessageEvent, { type: "done" }>).message;
  assert.equal((msg2.content[1] as { text: string }).text, "reply 2: Second question");
  // Context grows even though the spend delta is the same as on turn 1.
  assert.equal(msg2.usage.input + msg2.usage.cacheRead + msg2.usage.output, 200);
  assert.equal(msg2.usage.output, estimateTokens(msg2));
  assert.equal(msg2.usage.cacheRead, 0);
  assert.equal(pool.getStatus(dir)?.cumulativeUsage?.cachedReadTokens, 20);
  assert.equal(msg2.usage.totalTokens, 200);
  assert.equal(pool.getStatus(dir)?.cumulativeUsage?.totalTokens, 250);

  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.prompts.length, 2);
  assert.match(report.prompts[0], /Stay brief\./);
  assert.equal(report.prompts[1], "Second question");
  assert.equal(report.closeSession, true);
}));

test("a trailing thought closes the reply block without duplicating it", withTempDir(async (dir) => {
  // Closing the text block when a thought arrives leaves no open text for the
  // end of the turn, so the "no text came back" fallback must not run: it would
  // append the whole reply a second time. The event order pins that the reply
  // block closes before the next thought opens.
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false, setStatus: () => {} },
    args: [FAKE_AGENT, "--behavior", "provider-think-after-answer"],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  try {
    const stream = provider.streamSimple!(fakeModel(), transcript([userMessage("Question")]), {
      reasoning: "high",
    });
    const events = await collectEvents(stream);
    const done = events.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>;
    assert.deepEqual(done.message.content.map((block) => block.type), ["thinking", "text", "thinking"]);
    assert.equal((done.message.content[0] as { thinking: string }).thinking, "thought before");
    assert.equal((done.message.content[1] as { text: string }).text, "reply 1");
    assert.equal((done.message.content[2] as { thinking: string }).thinking, "thought after");
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "thinking_start" || event.type === "text_start" || event.type === "text_end"
          ? [`${event.type}:${event.contentIndex}`]
          : [],
      ),
      ["thinking_start:0", "text_start:1", "text_end:1", "thinking_start:2"],
    );
  } finally {
    await pool.reset();
  }
}));

test("each step's reasoning sits above the text it belongs to, answer last", withTempDir(async (dir) => {
  // Live shape from vibe-acp 3.1.5 on a two-step turn: narration, reasoning for
  // the next step, answer. A shared text block made the answer the tail of a
  // block that had been growing since the first narration line, and merged
  // reasoning put step 2's thought above step 1's text.
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false, setStatus: () => {} },
    args: [FAKE_AGENT, "--behavior", "provider-narrate-between-steps"],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  try {
    const stream = provider.streamSimple!(fakeModel(), transcript([userMessage("Question")]), {
      reasoning: "high",
    });
    const events = await collectEvents(stream);
    const done = events.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>;
    assert.deepEqual(done.message.content.map((block) => block.type), [
      "thinking",
      "text",
      "thinking",
      "text",
    ]);
    assert.equal((done.message.content[0] as { thinking: string }).thinking, "plan");
    assert.equal((done.message.content[1] as { text: string }).text, "First, I check.");
    assert.equal((done.message.content[2] as { thinking: string }).thinking, "now answer");
    assert.equal((done.message.content[3] as { text: string }).text, "The answer is 42.");
  } finally {
    await pool.reset();
  }
}));

test("provider counts a per-turn prompt result without losing the session totals", withTempDir(async (dir) => {
  // Vibe 3.2.0 sends this turn's spend in the prompt result and the session's
  // cumulative counters in `usage_update`. Treating the result as a total used
  // to replace the input/output counts with one turn's spend, so every turn
  // after the first looked like it spent far less than it did.
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-split-usage"],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel("fake-one");
  try {
    const turn1Messages: Message[] = [systemMessage("Stay brief."), userMessage("First question")];
    const done1 = (
      await collectEvents(provider.streamSimple!(model, transcript(turn1Messages)))
    ).at(-1);
    assert.equal(done1?.type, "done");
    const msg1 = (done1 as Extract<AssistantMessageEvent, { type: "done" }>).message;
    assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 125,
      cachedReadTokens: 10,
    });

    const turn2Messages: Message[] = [...turn1Messages, msg1, userMessage("Second question")];
    const done2 = (
      await collectEvents(provider.streamSimple!(model, transcript(turn2Messages)))
    ).at(-1);
    assert.equal(done2?.type, "done");
    // Both turns are counted: the counters are the session's, not one turn's.
    assert.deepEqual(pool.getStatus(dir)?.cumulativeUsage, {
      inputTokens: 200,
      outputTokens: 50,
      totalTokens: 250,
      cachedReadTokens: 20,
    });
  } finally {
    // A failing assertion must not leave the warm agent running.
    await pool.reset();
  }
}));

test("provider starts a fresh session when the transcript diverges", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-multi"],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel("fake-one");
  const turn1Messages: Message[] = [systemMessage("Sys A"), userMessage("Turn 1")];
  const events1 = await collectEvents(provider.streamSimple!(model, transcript(turn1Messages)));
  const msg1 = (events1.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>).message;

  // Diverge by changing system prompt (e.g., compaction or mode switch).
  const divergedMessages: Message[] = [systemMessage("Sys B"), userMessage("Turn 1"), msg1, userMessage("Turn 2")];
  const events2 = await collectEvents(provider.streamSimple!(model, transcript(divergedMessages)));
  const msg2 = (events2.at(-1) as Extract<AssistantMessageEvent, { type: "done" }>).message;
  // Fresh agent process starts turnCount back at 1.
  assert.match((msg2.content[1] as { text: string }).text, /reply 1:/);

  await pool.reset();
}));

test("provider asks UI for permission when interactive and cancels cleanly on abort", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const prompts: string[] = [];

  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "ask" }),
    ui: {
      hasUI: () => true,
      confirm: async (title, message) => {
        prompts.push(`${title}: ${message}`);
        return true;
      },
    },
    args: [FAKE_AGENT, "--report", reportPath],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel("fake-one");
  const events = await collectEvents(
    provider.streamSimple!(model, transcript([userMessage("Run ls")])),
  );
  const done = events.at(-1);
  assert.equal(done?.type, "done");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /bash: ls -la/);

  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
}));

test("bridge opt-in does not bypass approval for Vibe-native tools", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const prompts: string[] = [];
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "ask" }),
    ui: {
      hasUI: () => true,
      confirm: async (title, message) => {
        prompts.push(`${title}: ${message}`);
        return true;
      },
    },
    args: [FAKE_AGENT, "--report", reportPath],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath, PI_VIBE_ACP_CLIENT_TOOLS: "1" }),
    signal: new AbortController().signal,
  });

  const system: Message = {
    role: "system",
    content: "Use the available tools.",
    toolsAdded: ["write", "bash"].map((name) => ({ name, description: name, parameters: {} })),
    timestamp: Date.now(),
  };
  const events = await collectEvents(
    provider.streamSimple!(fakeModel(), transcript([system, userMessage("Run ls")])),
  );
  assert.equal(events.at(-1)?.type, "done");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0] ?? "", /bash: ls -la/);
  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
}));

test("default settings answer Vibe's requests with no dialog, like Pi's own tools", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const prompts: string[] = [];

  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({}),
    ui: {
      hasUI: () => true,
      confirm: async (title, message) => {
        prompts.push(`${title}: ${message}`);
        return true;
      },
    },
    args: [FAKE_AGENT, "--report", reportPath],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const events = await collectEvents(
    provider.streamSimple!(fakeModel("fake-one"), transcript([userMessage("Run ls")])),
  );
  assert.equal(events.at(-1)?.type, "done");
  assert.deepEqual(prompts, []);

  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.deepEqual(report.permissionOutcomes, ["selected:allow_once"]);
}));

test("provider aborts cleanly and drops the warm session", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "slow"],
    abortGraceMs: 500,
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const controller = new AbortController();
  const model = fakeModel("fake-one");
  const stream = provider.streamSimple!(
    model,
    transcript([userMessage("Slow task")]),
    { signal: controller.signal },
  );

  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (event.type === "text_delta" && !controller.signal.aborted) {
      controller.abort();
    }
  }

  const end = events.at(-1);
  assert.equal(end?.type, "error");
  assert.equal((end as { reason: string }).reason, "aborted");
  assert.equal(pool.getStatus(dir), undefined);
}));

test("provider restores the persisted model when the warm session closes", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--report", reportPath],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  // fake-one is the agent's persisted model; ask for fake-two instead.
  const other = modelFromDiscovery({ id: "fake-two", name: "Fake two", thinkingLevels: ["off", "low", "high"] });
  const events = await collectEvents(
    provider.streamSimple!(other, transcript([userMessage("Switch models")])),
  );
  assert.equal(events.at(-1)?.type, "done");

  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  // ACP has no session-scoped model option, so the switch persisted to the
  // user's config; closing the session must put the original value back.
  assert.deepEqual(report.configOptions, [
    { configId: "model", value: "fake-two" },
    { configId: "model", value: "fake-one" },
  ]);
}));

test("provider keeps the persisted model when the turn never changed it", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--report", reportPath],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const events = await collectEvents(
    provider.streamSimple!(fakeModel("fake-one"), transcript([userMessage("Stay put")])),
  );
  assert.equal(events.at(-1)?.type, "done");

  await pool.reset();
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.deepEqual(report.configOptions, []);
}));

test("provider serializes concurrent turns so one ACP session never takes two prompts", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-overlap", "--report", reportPath],
  });

  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = fakeModel("fake-one");
  const [first, second] = await Promise.all([
    collectEvents(provider.streamSimple!(model, transcript([userMessage("First")]))),
    collectEvents(provider.streamSimple!(model, transcript([userMessage("Second")]))),
  ]);

  // Both turns must answer their own prompt: an unserialized pair overwrites the
  // active callback map, so one stream loses its text entirely.
  assert.match(textOf(first), /First$/);
  assert.match(textOf(second), /Second$/);

  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.equal(report.overlaps, 0, "the pool let two prompts run on one session at once");

  await pool.reset();
}));

test("provider auth check hides provider when vibe-acp is missing", async () => {
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => process.cwd(),
    getSettings: () => ({}),
    checkAvailable: () => false,
  });

  const status = await provider.auth.apiKey!.check!({
    ctx: authCtx(),
    signal: new AbortController().signal,
  });
  assert.equal(status, undefined);
});

test("provider names the stage and turns silence into a visible status", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const statuses: Array<string | undefined> = [];

  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: {
      hasUI: () => false,
      setStatus: (_key, text) => statuses.push(text),
    },
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", reportPath],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  // Reasoning is the first thing Vibe produces; before it there is only silence.
  await collectEvents(
    provider.streamSimple!(fakeModel("fake-one"), transcript([
      systemMessage("Stay brief."),
      userMessage("First question"),
    ]), { reasoning: "high" }),
  );

  assert.equal(statuses[0], "vibe · starting", "status is named before the handshake completes");
  assert.ok(statuses.includes("vibe · thinking"), "reasoning changes the status");
  assert.ok(statuses.includes("vibe · replying"), "text changes the status");
  await pool.reset();
}));

test("pool reports a silent agent instead of waiting out the deadline", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const idles: number[] = [];
  const abort = new AbortController();

  const result = await pool.runTurn({
    cwd: dir,
    messages: [systemMessage("Stay brief."), userMessage("Do it")],
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "hang", "--report", join(dir, "report.json")],
    // Bounded so a regression against the old tree fails in seconds instead of
    // sitting out the real fifteen-minute turn deadline.
    timeoutMs: 3_000,
    idleReportMs: 40,
    abortGraceMs: 50,
    onIdle: (silentMs) => {
      idles.push(silentMs);
      abort.abort();
    },
    signal: abort.signal,
  });

  assert.ok(idles.length >= 1, "onIdle fired while the agent said nothing");
  assert.ok(idles[0]! >= 40, `silentMs should reflect the silence, got ${idles[0]}`);
  assert.equal(result.cancelled, true);
  await pool.reset();
}));

function spawnCount(path: string): number {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

test("prewarm opens the agent once and the first turn adopts it", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    messages: [] as Message[],
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", join(dir, "report.json"), "--spawn-log", spawnLog],
  };

  try {
    await pool.prewarm(spec);
    assert.equal(spawnCount(spawnLog), 1, "prewarm started an agent");
    const warm = pool.getStatus(dir);
    assert.ok(warm, "prewarm left a session ready");

    // Two prewarms in the same workspace must not open two agents.
    await pool.prewarm(spec);
    assert.equal(spawnCount(spawnLog), 1);

    const result = await pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("First question")],
    });

    // The turn used the prewarmed agent: no second handshake, same session.
    assert.equal(spawnCount(spawnLog), 1, "the turn paid the handshake a second time");
    assert.equal(pool.getStatus(dir)?.sessionId, warm.sessionId);
    assert.match(result.text, /reply 1:/);
  } finally {
    // A failed assertion must not leave an agent holding the event loop open.
    await pool.reset();
  }
}));

test("prewarm and turn racing still use one agent", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    messages: [systemMessage("Stay brief."), userMessage("First question")] as Message[],
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    // Slow handshake so the turn provably starts while the prewarm is open.
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      join(dir, "report.json"),
      "--spawn-log",
      spawnLog,
      "--init-delay",
      "120",
    ],
  };

  try {
    const warming = pool.prewarm(spec);
    const turn = pool.runTurn(spec);
    await Promise.all([warming, turn]);
    assert.equal(spawnCount(spawnLog), 1, "the race opened two agents");
  } finally {
    await pool.reset();
  }
}));

/** Pids of the agents a spawn log recorded, oldest first. */
function spawnPids(path: string): number[] {
  try {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { pid: number }).pid);
  } catch {
    return [];
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a different executable replaces the warm worker instead of reusing it", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  // A second path to the same program: what changes is how the agent was
  // launched, which is the thing a running process cannot be talked out of.
  const otherBinary = join(dir, process.platform === "win32" ? "node-alias.exe" : "node-alias");
  if (process.platform === "win32") copyFileSync(process.execPath, otherBinary);
  else symlinkSync(process.execPath, otherBinary);

  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      reportPath,
      "--spawn-log",
      spawnLog,
    ],
  };

  try {
    await pool.prewarm({ ...spec, messages: [] });
    const warmed = pool.getStatus(dir);
    assert.ok(warmed, "prewarm left a session ready");

    const reused = await pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("First question")],
    });
    assert.equal(spawnCount(spawnLog), 1, "the matching launch was not adopted");
    assert.equal(pool.getStatus(dir)?.sessionId, warmed.sessionId);
    assert.match(reused.text, /reply 1:/);

    // Same workspace, same args, different program. The warm agent was spawned
    // by the old executable, so it must be replaced, not reused.
    const replaced = await pool.runTurn({
      ...spec,
      command: otherBinary,
      messages: [systemMessage("Stay brief."), userMessage("Second question")],
    });

    assert.equal(spawnCount(spawnLog), 2, "the agent launched for the old executable was reused");
    // Turn numbers restart because a new process is answering.
    assert.match(replaced.text, /reply 1: Second question/);

    const pids = spawnPids(spawnLog);
    await waitFor(() => !isAlive(pids[0]!), "the replaced worker to exit");
  } finally {
    await pool.reset();
  }

  // Disposal closes the ACP session before the process goes away.
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as { closeSession: boolean };
  assert.equal(report.closeSession, true);
}));

test("a different launch environment replaces the warm worker instead of reusing it", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  // `HOME` decides which Vibe configuration the agent opens, so a warm agent
  // started under another one is not the agent this turn asked for.
  const homeA = join(dir, "home-a");
  const homeB = join(dir, "home-b");
  const envA = { ...process.env, HOME: homeA };
  const envB = { ...process.env, HOME: homeB };
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      reportPath,
      "--spawn-log",
      spawnLog,
    ],
  };

  try {
    await pool.prewarm({ ...spec, env: envA, messages: [] });
    const warmed = pool.getStatus(dir);
    assert.ok(warmed, "prewarm left a session ready");

    // The same environment must still be adopted: the fingerprint has to be
    // stable, not merely different every time it is computed.
    await pool.runTurn({
      ...spec,
      env: envA,
      messages: [systemMessage("Stay brief."), userMessage("First question")],
    });
    assert.equal(spawnCount(spawnLog), 1, "an unchanged environment was treated as a new launch");
    assert.equal(pool.getStatus(dir)?.sessionId, warmed.sessionId);

    const replacement = await pool.runTurn({
      ...spec,
      env: envB,
      messages: [systemMessage("Stay brief."), userMessage("Second question")],
    });
    assert.equal(spawnCount(spawnLog), 2, "the agent launched under the old environment was reused");
    assert.match(replacement.text, /reply 1: Second question/, "the old agent answered the new turn");

    await pool.prewarm({ ...spec, env: { ...envB, VIBE_HOME: join(dir, "vibe-home") }, messages: [] });
    assert.equal(spawnCount(spawnLog), 3, "prewarm ignored the new Vibe config root");

    const pids = spawnPids(spawnLog);
    await waitFor(() => pids.slice(0, 2).every((pid) => !isAlive(pid)), "the replaced workers to exit");
  } finally {
    await pool.reset();
  }
}));

test("an omitted environment is the same launch as the process environment", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      reportPath,
      "--spawn-log",
      spawnLog,
    ],
  };

  try {
    // `AcpClient` spawns with `options.env ?? process.env`, so no environment
    // and the explicit process environment describe the same launch.
    await pool.prewarm({ ...spec, messages: [] });
    await pool.runTurn({
      ...spec,
      env: { ...process.env },
      messages: [systemMessage("Stay brief."), userMessage("First question")],
    });
    assert.equal(spawnCount(spawnLog), 1, "an omitted environment looked like a different launch");

    // And the other way round, so neither spelling is special-cased.
    await pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("Second question")],
    });
    assert.equal(spawnCount(spawnLog), 1, "dropping the explicit environment replaced the worker");
  } finally {
    await pool.reset();
  }
}));

test("launch profiles distinguish missing and empty search paths", () => {
  assert.notEqual(describeLaunch({ env: {} }), describeLaunch({ env: { PATH: "" } }));
});

test("launch profiles use Windows PATH casing and duplicate precedence", {
  skip: process.platform !== "win32",
}, () => {
  const withPath = (path: string) => describeLaunch({ env: { Path: path } });
  assert.equal(withPath("first"), describeLaunch({ env: { PATH: "first" } }));
  assert.notEqual(withPath("first"), withPath("second"));
  assert.equal(withPath("first"), describeLaunch({ env: { Path: "ignored", PATH: "first" } }));
});

test("a changed ACP client version is a different launch", () => {
  assert.equal(describeLaunch({}), describeLaunch({ clientVersion: "unknown" }));
  assert.notEqual(describeLaunch({ clientVersion: "1" }), describeLaunch({ clientVersion: "2" }));
});

test("a different ACP client name replaces the warm worker instead of reusing it", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  // The client name is negotiated at `initialize`, so it is part of the launch
  // profile rather than something a running session can be told again.
  const envWith = (name: string) => ({ ...process.env, PI_VIBE_ACP_CLIENT_NAME: name });
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      reportPath,
      "--spawn-log",
      spawnLog,
    ],
  };

  try {
    await pool.prewarm({ ...spec, env: envWith("pi-first"), messages: [] });
    await pool.runTurn({
      ...spec,
      env: envWith("pi-first"),
      messages: [systemMessage("Stay brief."), userMessage("First question")],
    });
    assert.equal(spawnCount(spawnLog), 1, "an unchanged client name replaced the worker");

    const replaced = await pool.runTurn({
      ...spec,
      env: envWith("pi-second"),
      messages: [systemMessage("Stay brief."), userMessage("Second question")],
    });
    assert.equal(spawnCount(spawnLog), 2, "the agent that introduced itself as another client was reused");
    assert.equal(pool.getLastDecision(dir)?.reason, "launch-config-changed");
    // Turn numbers restart because a new process is answering.
    assert.match(replaced.text, /reply 1: Second question/);

    const pids = spawnPids(spawnLog);
    await waitFor(() => !isAlive(pids[0]!), "the replaced worker to exit");
  } finally {
    await pool.reset();
  }

  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    initialize: { clientInfo?: { name?: string } } | null;
  };
  assert.equal(
    report.initialize?.clientInfo?.name,
    "pi-second",
    "the replacement did not announce the new client name",
  );
}));

test("a turn can be cancelled while waiting for prewarm", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const prewarmAbort = new AbortController();
  const turnAbort = new AbortController();
  const spec = {
    cwd: dir,
    messages: [userMessage("Do it")],
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "hang-init", "--report", join(dir, "report.json")],
    timeoutMs: 1_000,
  };
  const warming = pool.prewarm({ ...spec, signal: prewarmAbort.signal });
  const turn = pool.runTurn({ ...spec, signal: turnAbort.signal });
  const cancelled = assert.rejects(turn, /prompt cancelled/);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Let the turn reach the wait before aborting it, but leave prewarm blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    turnAbort.abort();
    await Promise.race([
      cancelled,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("cancel waited for prewarm")), 500);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    prewarmAbort.abort();
    await warming;
    await cancelled;
    await pool.reset();
  }
}));

test("a failed prewarm is silent and leaves no session behind", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  try {
    await pool.prewarm({
      cwd: dir,
      messages: [],
      model: "fake-one",
      permission: "deny",
      command: join(dir, "definitely-not-a-binary"),
    });
    assert.equal(pool.getStatus(dir), undefined);
  } finally {
    await pool.reset();
  }
}));

test("reset during a prewarm does not resurrect the session", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const warming = pool.prewarm({
    cwd: dir,
    messages: [],
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "normal", "--report", join(dir, "report.json"), "--init-delay", "80"],
  });
  try {
    await pool.reset();
    await warming;
    assert.equal(pool.getStatus(dir), undefined, "a session outlived the reset that cancelled it");
  } finally {
    await pool.reset();
  }
}));

test("reset reaps a prewarm that never completes its handshake", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const abort = new AbortController();
  const fallback = AbortSignal.timeout(3_000);
  const reportPath = join(dir, "report.json");
  const spawnLog = join(dir, "spawns.log");
  const warming = pool.prewarm({
    cwd: dir,
    messages: [],
    model: "fake-one",
    permission: "deny",
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "hang-init", "--report", reportPath, "--spawn-log", spawnLog],
    signal: AbortSignal.any([abort.signal, fallback]),
  });
  try {
    await waitFor(() => spawnCount(spawnLog) > 0, "prewarm child to start");
    await pool.reset(dir);
    assert.equal(fallback.aborted, false, "reset did not cancel the handshake itself");
    // The fake writes its report at process exit, not at receipt of the abort.
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.behavior, "hang-init");
    await warming;
    assert.equal(pool.getStatus(dir), undefined);
  } finally {
    abort.abort();
    await warming;
    await pool.reset();
  }
}));

test("an unsupported thinking level snaps to one the model offers", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false },
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", reportPath],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  // The fake agent offers off/low/high, so "medium" is not a level it has. It
  // used to send nothing, which left Vibe at whatever config.toml persisted.
  const model = fakeModel("fake-one");
  await collectEvents(
    provider.streamSimple!(model, transcript([systemMessage("Stay brief."), userMessage("Q")]), {
      reasoning: "medium",
    }),
  );

  await pool.reset();
  const configs: Array<{ configId: string; value: string }> =
    JSON.parse(readFileSync(reportPath, "utf8")).configOptions;
  assert.deepEqual(
    configs.find((option) => option.configId === "thinking"),
    { configId: "thinking", value: "high" },
    "medium must snap to a level the model offers, not vanish",
  );
}));

test("a level the model lacks snaps down or up instead of deferring to Vibe's config", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false },
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      reportPath,
      // Vibe's own config sits at "high" and the agent offers low/medium/high;
      // the model below offers the same three, so nothing is snapped away as
      // unsupported by the agent — only Pi's "minimal" needs snapping.
      "--thinking-levels",
      "low,medium,high",
      "--thinking-current",
      "high",
    ],
  });
  await provider.auth.apiKey!.resolve({
    ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
    signal: new AbortController().signal,
  });

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake (no minimal)",
    thinkingLevels: ["low", "medium", "high"],
  });
  await collectEvents(
    provider.streamSimple!(model, transcript([systemMessage("Stay brief."), userMessage("Q")]), {
      reasoning: "minimal",
    }),
  );

  await pool.reset();
  const configs: Array<{ configId: string; value: string }> =
    JSON.parse(readFileSync(reportPath, "utf8")).configOptions;
  assert.deepEqual(
    configs.find((option) => option.configId === "thinking"),
    { configId: "thinking", value: "low" },
    "minimal must snap to the cheapest level the model has, not leave the persisted high",
  );
}));

test("silence is measured from the prompt, not from when the agent was opened", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    // This agent never speaks: it sends no prompt echo, no permission request,
    // and no answer, so nothing but the clock can make it look alive.
    args: [FAKE_AGENT, "--behavior", "hang", "--report", join(dir, "report.json")],
    // A quarter-second watchdog. The pre-prompt gap below must be much larger
    // than this, so "measured from the prompt" and "measured from when the agent
    // was opened" cannot produce the same number under CI timing jitter.
    idleReportMs: 250,
  };
  const abort = new AbortController();

  try {
    await pool.prewarm({ ...spec, messages: [] });
    // The agent sat idle after being opened. That gap is not silence *during* a
    // turn, and reporting it as the turn's silence is what made the status line
    // claim `silent 3m` moments into a fresh turn.
    const idleGapMs = 1_500;
    await delay(idleGapMs);

    const reports: number[] = [];
    const turn = pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("Do it")],
      abortGraceMs: 50,
      signal: abort.signal,
      onIdle: (silentMs) => {
        reports.push(silentMs);
        abort.abort();
      },
    });
    await turn;

    assert.ok(reports.length >= 1, "the watchdog reported the silence");
    // Correct reports are a watchdog interval or two (~250-750ms). Counting the
    // pause instead puts the first one at the whole gap, so the bound is the gap
    // itself rather than a number the correct path can hit.
    assert.ok(
      reports[0]! < idleGapMs,
      `the report counted time before the prompt (${reports[0]}ms >= ${idleGapMs}ms gap), not this turn's silence`,
    );
  } finally {
    await pool.reset();
  }
}));

function toolResultMessage(toolCallId: string, text: string): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "tool",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  };
}

test("an idle warm session is reaped and restores the persisted model", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool({ idleReapMs: 120 });
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-multi", "--report", reportPath, "--spawn-log", spawnLog],
  });

  try {
    await provider.auth.apiKey!.resolve({
      ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
      signal: new AbortController().signal,
    });

    // fake-one is the agent's persisted model; ask for fake-two so closing the
    // worker has a persisted setting to put back.
    const other = modelFromDiscovery({ id: "fake-two", name: "Fake two", thinkingLevels: ["off", "low", "high"] });
    const events = await collectEvents(
      provider.streamSimple!(other, transcript([userMessage("Switch models")])),
    );
    assert.equal(events.at(-1)?.type, "done");
    assert.ok(pool.getStatus(dir), "the turn left no warm session to reap");

    // Vibe stays selected, but nothing prompted the worker: it is 160-280 MB of
    // nothing, so the pool closes it through the ordinary disposal path.
    await waitFor(() => pool.getStatus(dir) === undefined, "the idle warm session to be reaped");
    assert.equal(pool.getLastDecision(dir)?.reason, "idle-expiry");
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(reportPath, "utf8")).configOptions.length === 2;
      } catch {
        return false;
      }
    }, "the reaped session to restore the persisted model");

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.configOptions, [
      { configId: "model", value: "fake-two" },
      { configId: "model", value: "fake-one" },
    ]);
    assert.equal(report.closeSession, true, "the reaped session was not closed");

    // The next turn pays a fresh handshake: reaping disposed the old worker
    // rather than only forgetting it.
    const again = await collectEvents(
      provider.streamSimple!(fakeModel("fake-two"), transcript([userMessage("Second question")])),
    );
    assert.equal(again.at(-1)?.type, "done");
    assert.equal(spawnCount(spawnLog), 2, "the reaped worker was reused");
  } finally {
    await pool.reset();
  }
}));

test("a worker with a turn in flight is not reaped, and is reaped once it is idle", withTempDir(async (dir) => {
  const pool = new VibeSessionPool({ idleReapMs: 80 });
  try {
    // Six updates 80ms apart: the turn is provably alive across several idle
    // windows, so a reaper that reaped on the timer alone would kill it.
    const result = await pool.runTurn({
      cwd: dir,
      messages: [systemMessage("Stay brief."), userMessage("Keep going")],
      model: "fake-one",
      permission: "deny",
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", "keepalive-updates", "--report", join(dir, "report.json")],
      timeoutMs: 3_000,
    });

    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.cancelled, false);
    assert.ok(pool.getStatus(dir), "the turn's own session did not survive it");

    // Same pool, same configuration: now that the turn is over, the reaper acts.
    await waitFor(() => pool.getStatus(dir) === undefined, "the idle worker to be reaped");
  } finally {
    await pool.reset();
  }
}));

test("a parked turn is not reaped while Pi still owes it an action", withTempDir(async (dir) => {
  const pool = new VibeSessionPool({ idleReapMs: 80 });
  const reportPath = join(dir, "report.json");
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "approve" as const,
    capabilities: { fs: { writeTextFile: true } },
    command: process.execPath,
    args: [FAKE_AGENT, "--behavior", "client-tools", "--report", reportPath],
    timeoutMs: 5_000,
  };
  try {
    const first = await pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("do it")],
    });
    assert.equal(first.stopReason, "tool_use");
    const park = first.parks?.[0];
    assert.ok(park, "the agent asked Pi to do nothing");

    // Several idle windows pass while Vibe is suspended on Pi's answer: the
    // worker is not idle, it is holding a request Pi has not answered yet.
    await delay(300);
    assert.ok(pool.getStatus(dir), "the parked worker was reaped while Pi still owed it an action");

    // Pi answers, the same turn resumes, and only then does the idle clock apply.
    const resumed = await pool.runTurn({
      ...spec,
      messages: [
        systemMessage("Stay brief."),
        userMessage("do it"),
        toolResultMessage(park.id, "Wrote note.txt"),
      ],
    });
    assert.equal(resumed.stopReason, "end_turn");
    assert.match(resumed.text, /write=ok/, "the resumed turn never saw Pi's result");
    await waitFor(() => pool.getStatus(dir) === undefined, "the worker to be reaped once idle");
  } finally {
    await pool.reset();
  }
}));

test("a reaped worker finishes restoring its settings before a new turn opens one", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const gate = join(dir, "config-gate");
  const pool = new VibeSessionPool({ idleReapMs: 60 });
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      join(dir, "report.json"),
      "--spawn-log",
      spawnLog,
      // Hold the write that puts the persisted model back, so the window between
      // "worker released" and "settings restored" is one the test controls.
      "--config-gate",
      gate,
      "--config-gate-value",
      "fake-one",
    ],
  });

  try {
    await provider.auth.apiKey!.resolve({
      ctx: authCtx({ VIBE_ACP_BIN: process.execPath }),
      signal: new AbortController().signal,
    });

    const other = modelFromDiscovery({ id: "fake-two", name: "Fake two", thinkingLevels: ["off", "low", "high"] });
    const events = await collectEvents(
      provider.streamSimple!(other, transcript([userMessage("Switch models")])),
    );
    assert.equal(events.at(-1)?.type, "done");

    // The reaper released the workspace and is now restoring the model the
    // worker changed. A prompt arriving here must not open a second worker while
    // the config file still names what the first one is putting back.
    await waitFor(() => existsSync(`${gate}.requested`), "the reaped worker's settings restore to start");
    assert.equal(pool.getStatus(dir), undefined, "the reaper left the worker resident");

    const pending = collectEvents(
      provider.streamSimple!(fakeModel("fake-two"), transcript([userMessage("Second question")])),
    );
    await delay(200);
    assert.equal(spawnCount(spawnLog), 1, "a new agent opened while the old one was restoring settings");

    writeFileSync(gate, "");
    const again = await pending;
    assert.equal(again.at(-1)?.type, "done");
    assert.equal(spawnCount(spawnLog), 2, "the turn never opened a worker of its own");
  } finally {
    await pool.reset();
  }
}));

test("a prewarm also waits for a reaped worker's settings to be restored", withTempDir(async (dir) => {
  const spawnLog = join(dir, "spawns.log");
  const gate = join(dir, "config-gate");
  const pool = new VibeSessionPool({ idleReapMs: 60 });
  const spec = {
    cwd: dir,
    model: "fake-one",
    permission: "deny" as const,
    command: process.execPath,
    args: [
      FAKE_AGENT,
      "--behavior",
      "provider-multi",
      "--report",
      join(dir, "report.json"),
      "--spawn-log",
      spawnLog,
      "--config-gate",
      gate,
      "--config-gate-value",
      "fake-one",
    ],
  };

  try {
    // A turn that switches the persisted model, so closing the worker has
    // something to restore.
    const poolStatus = await pool.runTurn({
      ...spec,
      messages: [systemMessage("Stay brief."), userMessage("Switch models")],
      model: "fake-two",
    });
    assert.equal(poolStatus.stopReason, "end_turn");
    await waitFor(() => existsSync(`${gate}.requested`), "the reaped worker's settings restore to start");

    // Warming while the restore is still open must not read the value it is
    // replacing.
    const warming = pool.prewarm({ ...spec, messages: [] });
    await delay(200);
    assert.equal(spawnCount(spawnLog), 1, "prewarm opened a second agent mid-restore");

    writeFileSync(gate, "");
    await warming;
    assert.equal(spawnCount(spawnLog), 2, "prewarm never opened its own agent");
    assert.ok(pool.getStatus(dir), "prewarm left nothing warm");
  } finally {
    await pool.reset();
  }
}));

test("an approval dialog is not judged by the prompt's inactivity deadline", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  let asked = 0;
  try {
    const result = await pool.runTurn({
      cwd: dir,
      messages: [systemMessage("Stay brief."), userMessage("Do it")],
      model: "fake-one",
      permission: "ask",
      command: process.execPath,
      args: [FAKE_AGENT, "--behavior", "normal", "--report", join(dir, "report.json")],
      // The dialog outlives the inactivity window: waiting on a person is not
      // the agent going quiet, and the prompt's hard ceiling still bounds it.
      timeoutMs: 120,
      abortGraceMs: 50,
      confirm: async () => {
        asked += 1;
        await delay(250);
        return true;
      },
    });

    assert.equal(asked, 1, "the dialog was never opened");
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.cancelled, false);
  } finally {
    await pool.reset();
  }
}));
