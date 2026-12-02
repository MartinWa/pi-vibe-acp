import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { delay, waitFor } from "./helpers.js";
import { test } from "node:test";
import {
  flushVibeTeardowns,
  runVibeTask,
  readVibeDoctor,
  stripAnsi,
  VibeAcpError,
  type VibeProgress,
} from "../extensions/lib/vibe.js";
import { modelFacingText } from "../extensions/index.js";
import { fakeAgent, type FakeAgent } from "./helpers.js";

function spawnSpec(agent: FakeAgent) {
  return { command: agent.command, args: agent.args };
}

async function cleanupAgent(agent: FakeAgent): Promise<void> {
  // Windows cannot remove the working directory while the child is alive.
  await flushVibeTeardowns();
  agent.cleanup();
}

/**
 * The fake agent writes its report when it exits, and a finished run no longer
 * waits for that. Flush the deferred shutdown before reading it.
 */
async function reportOf(agent: FakeAgent) {
  await flushVibeTeardowns();
  return agent.report();
}

test("runs a turn, applies requested options, and reports Vibe's tokens", async () => {
  const agent = fakeAgent("normal");
  const progress: string[] = [];

  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "list the directory",
    ...spawnSpec(agent),
    permission: "approve",
    mode: "auto-approve",
    model: "fake-two",
    thinking: "high",
    onProgress: (snapshot) => progress.push(snapshot.text),
  });

  assert.equal(result.text, "Hello world");
  assert.deepEqual(result.toolCalls, ["bash: ls -la"]);
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.cancelled, false);
  assert.equal(result.usage?.totalTokens, 1234);
  assert.equal(result.usage?.inputTokens, 1200);
  assert.deepEqual(result.applied, {
    mode: "auto-approve",
    model: "fake-two",
    thinking: "high",
  });
  assert.equal(result.agent?.version, "3.1.4-fake");
  assert.ok(progress.length >= 1, "streamed at least one progress update");

  const report = await reportOf(agent);
  assert.equal(report.initialize?.clientInfo?.name, "pi");
  // The claim in README/CHANGELOG that Vibe cannot borrow Pi's authority rests on
  // this staying empty: no filesystem, terminal, elicitation, or MCP capabilities.
  assert.deepEqual(report.initialize?.clientCapabilities, {});
  assert.equal(report.newSession?.cwd, agent.dir);
  assert.deepEqual(report.configOptions, [
    { configId: "mode", value: "auto-approve" },
    { configId: "model", value: "fake-two" },
    { configId: "thinking", value: "high" },
  ]);
  // Mode went through the config option this agent advertises, so the dedicated
  // session method must not have been used.
  assert.deepEqual(report.modes, []);
  assert.equal(report.permissionOutcomes[0], "selected:allow_once");
  assert.equal(report.closeSession, true);

  await cleanupAgent(agent);
});

test("denies permission requests by default without failing the turn", async () => {
  const agent = fakeAgent("normal");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "read only",
    ...spawnSpec(agent),
  });

  assert.equal(result.text, "Hello world");
  assert.equal((await reportOf(agent)).permissionOutcomes[0], "cancelled");
  await cleanupAgent(agent);
});

test("asks the host when permission is 'ask' and honours the answer", async () => {
  const agent = fakeAgent("normal");
  const answers = [false, true];
  const prompts: string[] = [];

  const first = await runVibeTask({
    cwd: agent.dir,
    prompt: "edit something",
    ...spawnSpec(agent),
    permission: "ask",
    confirm: async ({ title, message }) => {
      prompts.push(`${title}: ${message}`);
      return answers.shift() ?? false;
    },
  });
  assert.equal(first.text, "Hello world");
  assert.equal((await reportOf(agent)).permissionOutcomes[0], "cancelled");
  assert.match(prompts[0] ?? "", /Vibe wants to act: bash: ls -la/);

  const secondAgent = fakeAgent("normal");
  await runVibeTask({
    cwd: secondAgent.dir,
    prompt: "edit something",
    ...spawnSpec(secondAgent),
    permission: "ask",
    confirm: async () => true,
  });
  assert.equal((await reportOf(secondAgent)).permissionOutcomes[0], "selected:allow_once");

  await cleanupAgent(agent);
  await cleanupAgent(secondAgent);
});

test("a missing cwd is reported as a missing cwd, not a missing binary", async () => {
  await assert.rejects(
    runVibeTask({
      cwd: join(process.cwd(), "definitely-not-a-real-directory"),
      prompt: "anything",
      // Keep the guard honest: if validation regressed, this test must not start
      // whatever real vibe-acp happens to be on PATH.
      command: "/nonexistent/definitely-not-vibe-acp",
    }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError);
      assert.match(error.message, /working directory .* does not exist/);
      assert.doesNotMatch(error.message, /not installed|install Mistral Vibe/);
      return true;
    },
  );
});

test("a startup failure is translated instead of leaking the raw error", async () => {
  const agent = fakeAgent("normal");
  await assert.rejects(
    runVibeTask({
      cwd: agent.dir,
      prompt: "anything",
      command: agent.command,
      // spawn() throws synchronously on a bad args type; that must not escape
      // runVibeTask as a bare TypeError.
      args: 42 as unknown as string[],
    }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError, `expected VibeAcpError, got ${String(error)}`);
      return true;
    },
  );
  await cleanupAgent(agent);
});

test("grants the session scope the dialog promises, so the same action stops asking", async () => {
  const agent = fakeAgent("ask-always");
  const prompts: string[] = [];

  await runVibeTask({
    cwd: agent.dir,
    prompt: "edit something",
    ...spawnSpec(agent),
    permission: "ask",
    confirm: async ({ message }) => {
      prompts.push(message);
      return true;
    },
  });

  // Taking the once-only grant here would put the identical dialog back in
  // front of the user on the next request for the same pattern.
  assert.equal((await reportOf(agent)).permissionOutcomes[0], "selected:allow_always");
  assert.match(prompts[0] ?? "", /Approve for the rest of this session\?/);
  assert.doesNotMatch(prompts[0] ?? "", /Approve once\?/);
  await cleanupAgent(agent);
});

test("shows the pattern a path grant covers and prefers the session-scoped one", async () => {
  const agent = fakeAgent("ask-path");
  const prompts: string[] = [];

  await runVibeTask({
    cwd: agent.dir,
    prompt: "read the hostname",
    ...spawnSpec(agent),
    permission: "ask",
    confirm: async ({ message }) => {
      prompts.push(message);
      return true;
    },
  });

  assert.equal((await reportOf(agent)).permissionOutcomes[0], "selected:allow_session_exact");
  // Vibe describes the requirement only in option metadata; without it the
  // dialog cannot say what "approve" would cover beyond "bash: ls -la".
  assert.match(prompts[0] ?? "", /outside workdir \(\/etc\/hostname\)/);
  assert.match(prompts[0] ?? "", /Allow this file only for this session/);
  await cleanupAgent(agent);
});

test("names a session-wide grant when that is all the agent offers", async () => {
  const agent = fakeAgent("ask-always-only");
  const prompts: string[] = [];

  await runVibeTask({
    cwd: agent.dir,
    prompt: "edit something",
    ...spawnSpec(agent),
    permission: "ask",
    confirm: async ({ message }) => {
      prompts.push(message);
      return true;
    },
  });

  assert.equal((await reportOf(agent)).permissionOutcomes[0], "selected:allow_always");
  assert.match(prompts[0] ?? "", /Approve for the rest of this session\?/);
  assert.doesNotMatch(prompts[0] ?? "", /Approve once\?/);
  await cleanupAgent(agent);
});

test("does not ask for approval of an unidentified tool call", async (t) => {
  const agent = fakeAgent("ask-unknown-tool");
  t.after(agent.cleanup);
  const confirm = t.mock.fn(async () => true);
  await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    permission: "ask",
    confirm,
  });
  assert.equal(confirm.mock.callCount(), 0);
  assert.deepEqual((await reportOf(agent)).permissionOutcomes, ["cancelled"]);
});

test("never turns client approval into a permanent Vibe grant", async (t) => {
  const agent = fakeAgent("ask-permanent-only");
  t.after(agent.cleanup);
  await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    permission: "approve",
  });
  assert.deepEqual((await reportOf(agent)).permissionOutcomes, ["cancelled"]);
});

test("approve answers with the session grant so Vibe stops asking", async (t) => {
  const agent = fakeAgent("ask-always");
  t.after(agent.cleanup);
  await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    permission: "approve",
  });
  assert.deepEqual((await reportOf(agent)).permissionOutcomes, ["selected:allow_always"]);
});

test("uses session/set_mode for agents that expose modes but no mode option", async () => {
  const agent = fakeAgent("modes-only");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    mode: "auto-approve",
  });

  assert.deepEqual(result.applied, { mode: "auto-approve" });
  const report = await reportOf(agent);
  assert.deepEqual(report.modes, ["auto-approve"]);
  assert.deepEqual(report.configOptions, []);
  await cleanupAgent(agent);
});

test("names the available modes when a modes-only agent has no such mode", async () => {
  const agent = fakeAgent("modes-only");
  await assert.rejects(
    runVibeTask({ cwd: agent.dir, prompt: "anything", ...spawnSpec(agent), mode: "nonsense" }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError);
      assert.match(error.message, /vibe has no mode "nonsense"/);
      assert.match(error.message, /accept-edits/);
      return true;
    },
  );
  assert.deepEqual((await reportOf(agent)).modes, []);
  await cleanupAgent(agent);
});

test("stalled initialization has its own deadline and diagnostic", async (t) => {
  const agent = fakeAgent("hang-init");
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const run = runVibeTask({ cwd: agent.dir, prompt: "anything", ...spawnSpec(agent) });
    const check = assert.rejects(run, (error: Error) => {
      assert.match(error.message, /initialize did not answer within 30s/);
      assert.match(error.message, /before the prompt was sent/);
      assert.doesNotMatch(error.message, /timeoutSeconds/);
      return true;
    });
    // Also advance past the old 120s deadline so an unfixed client fails fast.
    t.mock.timers.tick(120_000);
    t.mock.timers.reset();
    await check;
  } finally {
    t.mock.timers.reset();
    await cleanupAgent(agent);
  }
});

test("cancelling during startup reports a cancelled run, not a timeout", async () => {
  const agent = fakeAgent("hang-init");
  const controller = new AbortController();
  const startedAt = Date.now();
  const run = runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    signal: controller.signal,
  });

  setTimeout(() => controller.abort(), 100);
  const result = await run;

  assert.equal(result.cancelled, true);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.text, "");
  // No cancel notification exists for initialize, so the default 5s grace window
  // must not apply: the abort lands at once and only teardown remains.
  assert.ok(Date.now() - startedAt < 2_000, "startup abort waited out a grace window");
  await cleanupAgent(agent);
});

test("an already-aborted signal reports a cancelled run without starting Vibe", async () => {
  const controller = new AbortController();
  controller.abort();
  const sentinel = join(process.cwd(), `.started-${process.pid}-${Date.now()}`);
  const result = await runVibeTask({
    cwd: process.cwd(),
    prompt: "anything",
    // If a process were spawned it would create the sentinel and fail here;
    // a cancelled run with no file proves the agent never started.
    command: "/bin/sh",
    args: ["-c", `: > ${sentinel}`],
    signal: controller.signal,
  });
  assert.equal(result.cancelled, true);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(existsSync(sentinel), false, "an aborted run started the agent anyway");
});

test("keeps usage reports that carry counts without a total", async () => {
  // Not a regression test: this pins the newest-report-wins reading of Vibe's
  // cumulative counts, so a later change cannot quietly start summing reports.
  const agent = fakeAgent("usage-partial");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
  });

  assert.deepEqual(result.usage, {
    inputTokens: 900,
    outputTokens: 100,
    totalTokens: 1_000,
    cachedReadTokens: 0,
  });
  await cleanupAgent(agent);
});

test("reports this turn's usage without mixing it into the session totals", async () => {
  // The prompt result covers one turn while the counters cover the session.
  // Merging them reported one turn's input/output next to the session total.
  const agent = fakeAgent("usage-split");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
  });

  assert.deepEqual(result.usage, {
    inputTokens: 1_200,
    outputTokens: 34,
    totalTokens: 1_234,
    cachedReadTokens: 0,
  });
  await cleanupAgent(agent);
});

test("reports the option value the agent accepted, not the one requested", async () => {
  const agent = fakeAgent("config-stale");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
    model: "fake-two",
  });

  assert.deepEqual(result.applied, { model: "fake-one" });
  assert.deepEqual(result.adjusted, [
    { option: "model", requested: "fake-two", applied: "fake-one" },
  ]);
  assert.match(modelFacingText(result), /vibe kept model "fake-one" \(requested "fake-two"\)/);
  await cleanupAgent(agent);
});

test("does not close a session the agent never advertised closing", async () => {
  const agent = fakeAgent("no-close");
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "anything",
    ...spawnSpec(agent),
  });

  assert.equal(result.stopReason, "end_turn");
  const report = await reportOf(agent);
  assert.equal(report.closeSession, false);
  assert.deepEqual(report.methods.filter((m) => m === "session/close"), []);
  await cleanupAgent(agent);
});

test("refuses a model or mode Vibe does not offer, naming the alternatives", async () => {
  const agent = fakeAgent("normal");
  await assert.rejects(
    runVibeTask({
      cwd: agent.dir,
      prompt: "anything",
      ...spawnSpec(agent),
      mode: "nonsense",
    }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError);
      assert.match(error.message, /vibe has no mode "nonsense"/);
      assert.match(error.message, /accept-edits/);
      return true;
    },
  );
  await cleanupAgent(agent);
});

test("aborting cancels the turn cleanly and reports it", async () => {
  const agent = fakeAgent("slow");
  const controller = new AbortController();
  const run = runVibeTask({
    cwd: agent.dir,
    prompt: "long task",
    ...spawnSpec(agent),
    signal: controller.signal,
    timeoutMs: 5_000,
    onProgress: ({ text }) => {
      if (text) controller.abort();
    },
  });

  const result = await run;

  assert.equal(result.cancelled, true);
  assert.equal(result.stopReason, "cancelled");
  assert.equal(result.usage?.totalTokens, 13);
  assert.equal((await reportOf(agent)).cancelReceived, true);
  await cleanupAgent(agent);
});

test("a turn timeout names the silence instead of blaming a long task", async () => {
  const agent = fakeAgent("hang");
  await assert.rejects(
    runVibeTask({
      cwd: agent.dir,
      prompt: "never finishes",
      ...spawnSpec(agent),
      timeoutMs: 300,
    }),
    (error: unknown) => {
      assert.match((error as Error).message, /did not answer within 300ms/);
      // A deadline that fires after total silence is not a slow model; the
      // message has to say so, and say for how long.
      assert.match((error as Error).message, /no update from the agent for \d+s/);
      assert.match((error as Error).message, /stop the turn and retry/);
      return true;
    },
  );
  await cleanupAgent(agent);
});

test("a missing binary says how to install Vibe", async () => {
  await assert.rejects(
    runVibeTask({
      cwd: process.cwd(),
      prompt: "anything",
      command: "/nonexistent/definitely-not-vibe-acp",
    }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError);
      assert.match(error.message, /not installed or not on PATH/);
      assert.match(error.message, /uv tool install mistral-vibe/);
      return true;
    },
  );
});

test("strips terminal escapes so the transcript stays readable", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m and \u001b]0;title\u0007plain"), "red and plain");
  assert.equal(stripAnsi("bell\u0007 and null\u0000").replace(/\s+/g, " ").trim(), "bell and null");
});

test("doctor reports identity, auth methods, and session options without prompting", async () => {
  const agent = fakeAgent("normal");
  const doctor = await readVibeDoctor({ cwd: agent.dir, ...spawnSpec(agent) });

  assert.equal(doctor.agent?.version, "3.1.4-fake");
  assert.equal(doctor.protocolVersion, 1);
  assert.deepEqual((await reportOf(agent)).initialize?.clientCapabilities, {});
  assert.deepEqual(doctor.authMethods, ["browser-auth"]);
  assert.equal(doctor.configOptions.find((option) => option.id === "model")?.currentValue, "fake-one");
  assert.deepEqual((await reportOf(agent)).methods.filter((m) => m === "session/prompt"), []);
  await cleanupAgent(agent);
});

test("doctor explains a missing binary the same way a run does", async () => {
  await assert.rejects(
    readVibeDoctor({ cwd: process.cwd(), command: "/nonexistent/definitely-not-vibe-acp" }),
    (error: unknown) => {
      assert.ok(error instanceof VibeAcpError);
      assert.match(error.message, /uv tool install mistral-vibe/);
      return true;
    },
  );
});

test("streams the model's reasoning instead of counting it silently", async () => {
  const agent = fakeAgent("provider-multi");
  const snapshots: VibeProgress[] = [];

  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "explain the change",
    ...spawnSpec(agent),
    permission: "approve",
    onProgress: (snapshot) => snapshots.push(snapshot),
  });

  // The turn is announced before the handshake, so the caller is never showing
  // nothing while vibe-acp boots.
  assert.equal(snapshots[0]?.stage, "starting");
  // Reasoning arrives seconds before any text; it has to count as progress and
  // carry the reasoning itself, or the tool call looks hung.
  const reasoned = snapshots.filter((snapshot) => snapshot.stage === "thinking");
  assert.ok(reasoned.length >= 1, "a reasoning chunk produced a progress update");
  assert.match(reasoned.at(-1)?.thinking ?? "", /thinking turn 1/);
  assert.equal(result.thoughts, 1);
  assert.match(result.thinking ?? "", /thinking turn 1/);
  assert.equal(result.stage, "done");

  await cleanupAgent(agent);
});

test("keeps reporting progress while the agent is silent", async () => {
  const agent = fakeAgent("hang");
  const snapshots: VibeProgress[] = [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 1_500);

  try {
    await runVibeTask({
      cwd: agent.dir,
      prompt: "never answered",
      ...spawnSpec(agent),
      permission: "approve",
      // Bounded so this cannot stall for the real turn deadline if the
      // heartbeat regresses.
      timeoutMs: 3_000,
      abortGraceMs: 50,
      signal: abort.signal,
      onProgress: (snapshot) => {
        snapshots.push(snapshot);
        // The heartbeat is what proves the run is alive rather than stuck.
        if (snapshot.silentMs !== undefined && snapshot.silentMs >= 1_000) abort.abort();
      },
    });
  } finally {
    clearTimeout(timer);
  }

  const silent = snapshots.filter((snapshot) => (snapshot.silentMs ?? 0) >= 1_000);
  assert.ok(silent.length >= 1, "a heartbeat reported the silence");
  assert.ok(snapshots.length >= 2, "progress kept flowing during the silence");

  await cleanupAgent(agent);
});

test("returns the answer before session close is acknowledged", async () => {
  const agent = fakeAgent("normal");
  const gate = join(agent.dir, "close-gate");
  const run = runVibeTask({
    cwd: agent.dir,
    prompt: "list the directory",
    command: agent.command,
    args: [...agent.args, "--close-gate", gate],
    permission: "approve",
    timeoutMs: 2_000,
    signal: AbortSignal.timeout(4_000),
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("answer is blocked by session/close")), 3_000);
      }),
    ]);
    assert.equal(result.text, "Hello world");
    await waitFor(() => existsSync(`${gate}.requested`), "session close request");
    let flushed = false;
    const flush = flushVibeTeardowns().then(() => { flushed = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(flushed, false, "shutdown stopped tracking the blocked close");
    writeFileSync(gate, "");
    await flush;
    assert.equal(agent.report().closeSession, true);
  } finally {
    clearTimeout(timer);
    writeFileSync(gate, "");
    await run.catch(() => undefined);
    await cleanupAgent(agent);
  }
});

test("returns the answer without waiting for the agent to die", async () => {
  const agent = fakeAgent("normal");
  const reportPath = join(agent.dir, "report.json");
  const slowExit = {
    command: agent.command,
    args: [...agent.args, "--exit-delay", "400"],
  };

  const startedAt = Date.now();
  const result = await runVibeTask({
    cwd: agent.dir,
    prompt: "list the directory",
    ...slowExit,
    permission: "approve",
  });
  const elapsed = Date.now() - startedAt;

  assert.equal(result.text.trim(), "Hello world");
  // The agent lingers 400ms after stdin closes; the answer must not wait for it.
  // Without the deferred shutdown every one of these is slower by that much.
  await delay(60);
  assert.equal(existsSync(reportPath), false, "the run waited for the process to exit");

  // Shutdown still happens, and the host can wait for it on the way out.
  await flushVibeTeardowns();
  await waitFor(() => existsSync(reportPath), "the deferred teardown to finish");
  assert.equal(agent.report().closeSession, true);
  assert.ok(elapsed >= 0);

  await cleanupAgent(agent);
});
