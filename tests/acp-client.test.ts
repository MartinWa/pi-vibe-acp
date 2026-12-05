import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { AcpAbortError, AcpClient, AcpTimeoutError, resolveCommand } from "../extensions/lib/acp-client.js";
import { explainTurnError } from "../extensions/lib/vibe.js";
import { supportsSessionClose } from "../extensions/lib/protocol.js";
import { fakeAgent, delay, waitFor } from "./helpers.js";

function refusalMarker(agent: ReturnType<typeof fakeAgent>): string {
  const reportPath = agent.args[agent.args.indexOf("--report") + 1];
  return `${reportPath}.refused`;
}

function connect(agent: ReturnType<typeof fakeAgent>, overrides: Partial<ConstructorParameters<typeof AcpClient>[0]> = {}) {
  return new AcpClient({
    command: agent.command,
    args: agent.args,
    cwd: agent.dir,
    requestTimeoutMs: 5_000,
    ...overrides,
  });
}

test("survives unusable stdout lines and still answers", async () => {
  const agent = fakeAgent("garbage");
  const client = connect(agent, {
    onPermissionRequest: () => ({ outcome: "cancelled" }),
  });
  try {
    const init = await client.initialize({ name: "pi", version: "test" });
    assert.equal(init.agentInfo?.version, "3.1.4-fake");

    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "hello");
    assert.equal(prompt.stopReason, "end_turn");
    assert.equal(prompt.usage?.totalTokens, 1234);
  } finally {
    await client.dispose();
  }

  assert.equal(agent.report().behavior, "garbage");
  agent.cleanup();
});

test("times out with the method name instead of hanging", async () => {
  const agent = fakeAgent("hang");
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    await assert.rejects(
      client.prompt(session.sessionId, "never answered", { timeoutMs: 300 }),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.match(error.message, /session\/prompt did not answer within/);
        return true;
      },
    );
  } finally {
    await client.dispose();
  }
  agent.cleanup();
});

test("rejects in-flight requests when the agent dies, keeping stderr", async () => {
  const agent = fakeAgent("exit-mid");
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    await assert.rejects(client.prompt(session.sessionId, "boom"), (error: unknown) => {
      const message = (error as Error).message;
      assert.match(message, /agent exited before answering/);
      assert.match(message, /fake agent exploded/);
      return true;
    });
  } finally {
    await client.dispose();
  }
  agent.cleanup();
});

test("refuses client methods it never advertised", async () => {
  const agent = fakeAgent("ask-fs");
  const client = connect(agent);
  try {
    await client.initialize({ name: "pi", version: "test" });
    // The agent asks for a method this client never advertised; wait for its
    // record of the refusal rather than racing the teardown. Only the marker
    // matters: new URL(".", import.meta.url).pathname is POSIX-shaped
    // (/C:/... on Windows) and never exists there, so waiting on it hung.
    await waitFor(
      () => existsSync(refusalMarker(agent)),
      "the agent to record the refused client method",
    );
  } finally {
    await client.dispose();
  }

  const report = agent.report();
  assert.equal(report.unexpectedClientMethods.length, 1);
  assert.equal(report.unexpectedClientMethods[0].method, "fs/read_text_file");
  assert.equal(report.unexpectedClientMethods[0].error?.code, -32601);
  agent.cleanup();
});

test("dispose terminates an agent that never answers", async () => {
  const agent = fakeAgent("hang");
  const client = connect(agent);
  const startedAt = Date.now();
  await client.dispose();
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 10_000, `dispose took ${elapsed}ms`);
  await assert.rejects(client.request("initialize", {}), /connection is closed/);
  agent.cleanup();
});

test("session/close counts as advertised only when its capability is an object", () => {
  const init = (sessionCapabilities: unknown) =>
    ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities } }) as Parameters<
      typeof supportsSessionClose
    >[0];
  assert.equal(supportsSessionClose(init({ close: {} })), true);
  assert.equal(supportsSessionClose(init({ close: null })), false);
  assert.equal(supportsSessionClose(init({})), false);
  assert.equal(supportsSessionClose(init(undefined)), false);
});

test("a blank command override falls back to vibe-acp instead of crashing spawn", () => {
  assert.equal(resolveCommand(undefined), "vibe-acp");
  assert.equal(resolveCommand(""), "vibe-acp");
  assert.equal(resolveCommand("   "), "vibe-acp");
  assert.equal(resolveCommand(" /opt/vibe-acp "), "/opt/vibe-acp");
});

test("an abort waits out a real grace window instead of giving up at once", async () => {
  const agent = fakeAgent("ignore-cancel");
  const client = connect(agent, { requestTimeoutMs: 60_000 });
  const controller = new AbortController();

  const pending = client.prompt("fake-session", "never answered", {
    signal: controller.signal,
  });
  pending.catch(() => undefined);

  try {
    controller.abort();

    // No abortGraceMs passed: the default window must still be there. A spread
    // that overwrites the default with `undefined` would settle in ~0ms.
    const outcome = await Promise.race([
      pending.then(
        () => "settled",
        () => "settled",
      ),
      delay(400).then(() => "still waiting"),
    ]);
    assert.equal(outcome, "still waiting");
  } finally {
    await client.dispose();
  }

  await assert.rejects(pending, /cancelled|disposed|agent exited/);
  assert.equal(agent.report().cancelReceived, true);
  agent.cleanup();
});

test("a turn deadline cannot interrupt the cancellation grace window", async (t) => {
  const agent = fakeAgent("ignore-cancel");
  t.after(agent.cleanup);
  const client = connect(agent, { abortGraceMs: 150 });
  const controller = new AbortController();
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "never answered", {
      signal: controller.signal,
      timeoutMs: 50,
    });
    controller.abort();
    await assert.rejects(pending, AcpAbortError);
  } finally {
    await client.dispose();
  }
  assert.equal(agent.report().cancelReceived, true);
});

test("a request after dispose fails instead of writing to a dead pipe", async () => {
  const agent = fakeAgent("normal");
  const client = connect(agent);
  await client.dispose();
  await assert.rejects(client.request("session/new", {}), /connection is closed/);
  agent.cleanup();
});

test("session/prompt resets its inactivity deadline on session/update notifications", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  t.after(agent.cleanup);
  let updates = 0;
  const client = connect(agent, {
    onSessionUpdate: () => {
      updates += 1;
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    // 6 updates spaced 80ms apart (~480ms) exceeds the 200ms inactivity timeout.
    const prompt = await client.prompt(session.sessionId, "keep going", { timeoutMs: 200 });
    assert.equal(prompt.stopReason, "end_turn");
    assert.ok(updates >= 6, `expected at least 6 updates, got ${updates}`);
  } finally {
    await client.dispose();
  }
});

test("session/prompt resets its inactivity deadline on incoming agent requests", async (t) => {
  const agent = fakeAgent("keepalive-permission");
  t.after(agent.cleanup);
  const client = connect(agent, {
    onPermissionRequest: async () => {
      await delay(120);
      return { outcome: "selected", optionId: "allow_once" };
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "need permission", { timeoutMs: 200 });
    assert.equal(prompt.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
});

test("sessionless requests do not reset a prompt's inactivity deadline", async (t) => {
  const agent = fakeAgent("keepalive-sessionless");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // The agent keeps sending requests every 80ms and answers at ~480ms.
    await assert.rejects(client.prompt(session.sessionId, "silent session", { timeoutMs: 200 }), AcpTimeoutError);
  } finally {
    await client.dispose();
  }
});

test("aborting session/prompt prevents subsequent session/update notifications from re-arming the timeout", async (t) => {
  const agent = fakeAgent("keepalive-abort");
  t.after(agent.cleanup);
  const client = connect(agent, { abortGraceMs: 220 });
  const controller = new AbortController();
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "abort me", {
      signal: controller.signal,
      timeoutMs: 80,
      maxTimeoutMs: 100,
    });
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, AcpAbortError);
    // Wait past the inactivity window to verify no stray timer fires.
    await delay(120);
  } finally {
    await client.dispose();
  }
});

test("session/prompt still enforces its hard max ceiling even while activity keeps arriving", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // Updates arrive every 80ms (keeping the 200ms inactivity timer alive),
    // but the 250ms hard ceiling must still terminate the prompt.
    await assert.rejects(
      client.prompt(session.sessionId, "chatty forever", {
        timeoutMs: 200,
        maxTimeoutMs: 250,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.match(error.message, /session\/prompt reached its hard time limit of 250ms/);
        const explained = explainTurnError(error, 0, { silentMs: 10, stage: "agent_message_chunk" });
        assert.match(explained.message, /hard time limit of 250ms/);
        assert.doesNotMatch(explained.message, /no update|Nothing is coming|timeoutSeconds/);
        return true;
      },
    );
  } finally {
    await client.dispose();
  }
});

test("a paused inactivity deadline stops firing until the caller resumes it", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "waiting on Pi", { timeoutMs: 120 });
    pending.catch(() => undefined);

    // The agent is blocked on this client, not going quiet: silence is expected
    // for as long as the caller owns the wait, so the deadline must not fire.
    const resume = client.pausePromptInactivity(session.sessionId);
    const outcome = await Promise.race([
      pending.then(() => "settled", () => "settled"),
      delay(400).then(() => "still waiting"),
    ]);
    assert.equal(outcome, "still waiting", "a paused deadline fired anyway");

    // Resuming re-arms it from scratch: the parked wait does not eat the window
    // the agent gets to say something once it is working again.
    resume();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AcpTimeoutError);
      assert.match(error.message, /did not answer within 120ms/);
      return true;
    });
  } finally {
    await client.dispose();
  }
});

test("pausing the inactivity deadline leaves the hard ceiling armed", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "waiting on Pi", {
      timeoutMs: 120,
      maxTimeoutMs: 300,
    });
    client.pausePromptInactivity(session.sessionId);
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AcpTimeoutError);
      assert.equal(error.kind, "hard-cap");
      assert.match(error.message, /hard time limit of 300ms/);
      return true;
    });
  } finally {
    await client.dispose();
  }
});
