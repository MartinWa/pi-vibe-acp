#!/usr/bin/env node
/**
 * Minimal ACP agent used by the tests.
 *
 * Speaks newline-delimited JSON-RPC on stdio, behaves like a well-formed (and
 * occasionally badly-behaved) agent, and writes a JSON report on exit so tests
 * can assert what the client actually sent it.
 */
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

const behavior = flag("--behavior") ?? "normal";
const reportPath = flag("--report");
// One line per process this agent starts, so a test can prove a client reused
// a warm agent instead of paying the handshake again.
const spawnLog = flag("--spawn-log");
if (spawnLog) {
  appendFileSync(spawnLog, `${JSON.stringify({ pid: process.pid, behavior })}\n`);
}
// Delay the handshake response, to make an in-flight prewarm observable.
const initDelay = Number(flag("--init-delay") ?? 0);
// Delay each turn's answer, so a caller can observe a declared silence window.
const turnDelay = Number(flag("--turn-delay") ?? 0);
// Delay shutdown after stdin closes, so a client that defers teardown is
// observably different from one that waits for the process to die.
const exitDelay = Number(flag("--exit-delay") ?? 0);
const closeGate = flag("--close-gate");
// Hold the config write that sets `--config-gate-value` until the gate file
// exists, so a test controls how long a session's settings restore takes.
const configGate = flag("--config-gate");
const configGateValue = flag("--config-gate-value");
// Turn number on which the agent drops the connection after replying, so a
// warm session can fail after it has already produced output.
const exitOnTurn = Number(flag("--exit-on-turn") ?? 0);
// Text planted in an agent failure, so a test can prove it never reaches output
// that gets pasted into a bug report.
const errorSentinel = flag("--error-sentinel");

const report = {
  behavior,
  methods: [],
  initialize: null,
  newSession: null,
  prompts: [],
  configOptions: [],
  modes: [],
  permissionOutcomes: [],
  cancelReceived: false,
  closeSession: false,
  /** Client tools this client advertised, and what it answered for them. */
  clientCapabilities: null,
  clientToolCalls: [],
  clientToolResults: [],
  /** Prompts that arrived while another prompt was still pending. */
  overlaps: 0,
  unexpectedClientMethods: [],
};

const configOptions = () => [
  {
    id: "mode",
    name: "Session Mode",
    type: "select",
    currentValue: "accept-edits",
    options: [
      { value: "ask", name: "Ask" },
      { value: "accept-edits", name: "Accept edits" },
      { value: "auto-approve", name: "Auto approve" },
    ],
  },
  {
    id: "model",
    name: "Model",
    type: "select",
    category: "model",
    currentValue: "fake-one",
    options: [
      { value: "fake-one", name: "Fake One" },
      { value: "fake-two", name: "Fake Two" },
    ],
  },
  {
    id: "thinking",
    name: "Thinking",
    type: "select",
    currentValue: "low",
    options: [
      { value: "off", name: "Off" },
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
];

// Thinking options are the agent's own advertisement, independent of what a
// model claims to support, so tests can exercise a mismatch between the two.
const thinkingLevelsFlag = flag("--thinking-levels");
const thinkingCurrent = flag("--thinking-current");
let options = configOptions();
let discoverySessionCount = 0;
const modelId = flag("--model-id");
if (modelId) {
  options = options.map((option) => option.id === "model"
    ? { ...option, currentValue: modelId, options: [{ value: modelId, name: modelId }] }
    : option);
}
if (thinkingLevelsFlag || thinkingCurrent) {
  options = options.map((option) => {
    if (option.id !== "thinking") return option;
    const values = thinkingLevelsFlag ? thinkingLevelsFlag.split(",") : option.options.map((o) => o.value);
    return {
      ...option,
      currentValue: thinkingCurrent ?? option.currentValue,
      options: values.map((value) => ({ value, name: value })),
    };
  });
}
let pendingPromptId = null;
let pendingPromptSession = null;
let permissionSequence = 0;
let pendingPermission = null;
let slowTimer = null;
let turnCount = 0;
const outboundRequests = new Map();
/** Responses we are still waiting for, keyed by request id. */
const pendingClientRequests = new Map();
let clientRequestSequence = 7_000;

/**
 * Ask the client to act and wait for its answer. An unanswered request simply
 * stays pending, which is what an agent delegating file or shell work looks like
 * while the client decides how to run it.
 */
function clientRequest(method, params) {
  const id = ++clientRequestSequence;
  outboundRequests.set(id, method);
  const promise = new Promise((resolve) => pendingClientRequests.set(id, resolve));
  send({ jsonrpc: "2.0", id, method, params });
  return promise;
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id, result) => send({ jsonrpc: "2.0", id, result });
const respondError = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

function update(sessionId, payload) {
  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update: payload },
  });
}

function requestPermission(sessionId, promptId) {
  const id = 900 + ++permissionSequence;
  pendingPermission = { id, promptId, sessionId };
  const once = { optionId: "allow_once", name: "Allow once", kind: "allow_once" };
  const always = { optionId: "allow_always", name: "Always allow", kind: "allow_always" };
  const permanent = { optionId: "allow_always_permanent", name: "Always allow", kind: "allow_always" };
  const reject = { optionId: "reject_once", name: "Reject", kind: "reject_once" };
  // What Vibe 3.1.5 actually sends for a path outside the working directory:
  // the concrete pattern lives in the option metadata, not in the tool call.
  const requirement = {
    required_permissions: [
      {
        scope: "outside_directory",
        invocation_pattern: "/etc/hostname",
        session_pattern: "vibe-path:exact:/etc/hostname",
        label: "outside workdir (/etc/hostname)",
      },
    ],
  };
  const sessionExact = {
    optionId: "allow_session_exact",
    name: "Allow this file only for this session",
    kind: "allow_always",
    _meta: requirement,
  };
  const permanentExact = {
    optionId: "allow_permanent_exact",
    name: "Always allow this file",
    kind: "allow_always",
    _meta: requirement,
  };
  // Real agents are free to order these however they like; the client must not
  // read that order as a preference.
  const options =
    behavior === "ask-always"
      ? [always, once, reject]
      : behavior === "ask-always-only"
        ? [permanent, always, reject]
        : behavior === "ask-permanent-only"
          ? [permanent, reject]
          : behavior === "ask-path"
            ? [once, sessionExact, permanentExact, reject]
            : [once, reject];
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      // Vibe 3.1.5 sends only a reference; the title arrives in session/update.
      toolCall: { toolCallId: behavior === "ask-unknown-tool" ? "unknown-tool" : "tool-1" },
      options,
    },
  });
}

function finishTurn(promptId, sessionId) {
  if (turnDelay > 0) {
    setTimeout(() => finishTurnNow(promptId, sessionId), turnDelay);
    return;
  }
  finishTurnNow(promptId, sessionId);
}

function finishTurnNow(promptId, sessionId) {
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "world" },
  });
  if (behavior === "usage-split") {
    // Vibe 3.2.x: the counters are session-cumulative but the prompt result
    // covers this turn alone, so a single turn's spend is a fraction of them.
    update(sessionId, {
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 1200, completionTokens: 34, cachedTokens: 0, totalTokens: 1234 },
    });
    pendingPromptId = null;
    respond(promptId, {
      stopReason: "end_turn",
      usage: { inputTokens: 600, outputTokens: 17, totalTokens: 617 },
    });
    return;
  }
  if (behavior === "usage-partial") {
    // Counts but no total, and no usage on the response: the client must sum them.
    update(sessionId, {
      sessionUpdate: "usage_update",
      _meta: { promptTokens: 900, completionTokens: 100, cachedTokens: 0 },
    });
    pendingPromptId = null;
    respond(promptId, { stopReason: "end_turn" });
    return;
  }
  update(sessionId, {
    sessionUpdate: "usage_update",
    used: 1200,
    size: 128000,
    _meta: { promptTokens: 1200, completionTokens: 34, cachedTokens: 0, totalTokens: 1234 },
  });
  pendingPromptId = null;
  respond(promptId, {
    stopReason: "end_turn",
    usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234 },
  });
}

/** Apply one accepted config write and report the resulting options. */
function applyConfigOption(id, configId, value) {
  report.configOptions.push({ configId, value });
  if (behavior === "config-stale") {
    // The agent keeps its own value and reports it back; the client must not
    // claim the requested value was applied.
    respond(id, { configOptions: options });
    return;
  }
  options = options.map((candidate) =>
    candidate.id === configId ? { ...candidate, currentValue: value } : candidate,
  );
  respond(id, { configOptions: options });
}

function handlePrompt(message) {
  const sessionId = message.params?.sessionId ?? "fake-session";
  const promptText = (message.params?.prompt ?? [])
    .map((block) => (block?.type === "text" ? block.text : ""))
    .join("");
  report.prompts.push(promptText);
  turnCount += 1;

  if (exitOnTurn > 0 && turnCount >= exitOnTurn) {
    // A dropped connection on a later turn of a warm session: the agent replied
    // first, so a retry would repeat what the user has already seen.
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "half an answer" },
    });
    process.stderr.write("fake agent exploded after replying\n");
    process.exit(3);
  }

  if (behavior === "client-tools") {
    // Delegates the two things this client advertises, exactly as Vibe does:
    // a full-file write, then a command through create/wait/output/release.
    void (async () => {
      const write = await clientRequest("fs/write_text_file", {
        sessionId,
        path: "note.txt",
        content: "written by the client\n",
      });
      report.clientToolResults.push({ method: "fs/write_text_file", ...write });

      const create = await clientRequest("terminal/create", {
        sessionId,
        command: "printf",
        args: ["%s", "hello"],
        cwd: null,
        env: [{ name: "GREETING", value: "hi" }],
      });
      report.clientToolResults.push({ method: "terminal/create", ...create });
      const terminalId = create.result?.terminalId ?? null;

      const wait = await clientRequest("terminal/wait_for_exit", { sessionId, terminalId });
      report.clientToolResults.push({ method: "terminal/wait_for_exit", ...wait });
      const output = await clientRequest("terminal/output", { sessionId, terminalId });
      report.clientToolResults.push({ method: "terminal/output", ...output });
      const released = await clientRequest("terminal/release", { sessionId, terminalId });
      report.clientToolResults.push({ method: "terminal/release", ...released });

      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text:
            `write=${write.error ? "denied" : "ok"} ` +
            `exit=${wait.result?.exitCode} ` +
            `out=${String(output.result?.output ?? "").trim()}`,
        },
      });
      respond(message.id, {
        stopReason: "end_turn",
        usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
      });
    })();
    return;
  }

  if (
    behavior === "provider-multi"
    || behavior === "provider-estimated-fit"
    || behavior === "provider-context"
    || behavior === "provider-no-context"
    || behavior === "provider-split-usage"
  ) {
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: `thinking turn ${turnCount}` },
    });
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: `tool-${turnCount}`,
      title: `read: file-${turnCount}.ts`,
      kind: "read",
      status: "completed",
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `reply ${turnCount}: ${promptText}` },
    });
    // Session-cumulative usage grows each turn so tests can verify delta accounting.
    const large = behavior === "provider-context" || behavior === "provider-no-context";
    const perTurnInput = large ? 1_302_686 : 100;
    const perTurnOutput = large ? 8_160 : 25;
    const perTurnCached = large ? 1_288_576 : 10;
    const inputTokens = perTurnInput * turnCount;
    const outputTokens = perTurnOutput * turnCount;
    const cachedReadTokens = perTurnCached * turnCount;
    const totalTokens = inputTokens + outputTokens;
    if (behavior === "provider-context") {
      update(sessionId, { sessionUpdate: "usage_update", used: 180_000, size: 256_000 });
    }
    update(sessionId, {
      sessionUpdate: "usage_update",
      used: behavior === "provider-context" ? 32_000 : large || behavior === "provider-estimated-fit" ? 0 : 100 * turnCount,
      size: 256_000,
      _meta: { promptTokens: inputTokens, completionTokens: outputTokens, cachedTokens: cachedReadTokens, totalTokens },
    });
    respond(message.id, {
      stopReason: "end_turn",
      // `provider-split-usage` sends this turn alone; the older behaviors echo
      // the session totals, which is what vibe-acp ≤ 3.1.x did.
      usage: behavior === "provider-split-usage"
        ? {
          inputTokens: perTurnInput,
          outputTokens: perTurnOutput,
          cachedReadTokens: perTurnCached,
          totalTokens: perTurnInput + perTurnOutput,
        }
        : { inputTokens, outputTokens, cachedReadTokens, totalTokens },
    });
    return;
  }

  if (behavior === "provider-think-after-answer") {
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thought before" },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `reply ${turnCount}` },
    });
    // Vibe can reason again after text; that thought lands in its own block
    // after the reply, and the reply must not be repeated.
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "thought after" },
    });
    respond(message.id, {
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    return;
  }

  if (behavior === "provider-narrate-between-steps") {
    // The shape Vibe produced on a live two-step turn: reasoning, a line of
    // narration, reasoning for the next step, then the answer.
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "plan" },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "First, I check." },
    });
    update(sessionId, {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "now answer" },
    });
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "The answer is 42." },
    });
    respond(message.id, {
      stopReason: "end_turn",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    return;
  }

  if (behavior === "provider-overlap") {
    // Answers after a short delay so two turns issued at once really overlap if
    // the client lets them; `overlaps` records that the client did not serialize.
    if (pendingPromptId !== null) report.overlaps += 1;
    pendingPromptId = message.id;
    pendingPromptSession = sessionId;
    const replyText = `reply ${turnCount}: ${promptText}`;
    slowTimer = setTimeout(() => {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: replyText },
      });
      respond(message.id, {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });
      pendingPromptId = null;
      pendingPromptSession = null;
    }, 80);
    return;
  }

  if (behavior === "exit-mid") {
    const sentinel = errorSentinel ? `: ${errorSentinel}` : "";
    process.stderr.write(`fake agent exploded before answering${sentinel}\n`);
    process.exit(3);
  }

  if (behavior === "exit-mid-after-output") {
    // A dropped connection after the reply had already started: a retry would
    // repeat what the user has already seen.
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "half an answer" },
    });
    process.stderr.write("fake agent exploded after replying\n");
    process.exit(3);
  }

  if (behavior === "exit-mid-after-tool") {
    // The agent acted before the drop, so a replay would redo the action.
    update(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      title: "bash: rm -rf build",
      kind: "execute",
      status: "pending",
    });
    process.stderr.write("fake agent exploded after acting\n");
    process.exit(3);
  }

  if (behavior === "prompt-error") {
    // The agent rejects the request itself: a JSON-RPC error, not a lost
    // connection, so asking again changes nothing.
    respondError(message.id, -32602, "this model does not support the requested mode");
    return;
  }

  if (behavior === "hang" || behavior === "ignore-cancel") {
    pendingPromptId = message.id;
    pendingPromptSession = sessionId;
    return;
  }

  if (behavior === "keepalive-updates" || behavior === "keepalive-sessionless") {
    let count = 0;
    const iv = setInterval(() => {
      count += 1;
      if (behavior === "keepalive-sessionless") {
        send({ jsonrpc: "2.0", id: 3000 + count, method: "unrelated/ping", params: {} });
      } else {
        update(sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "." },
        });
      }
      if (count >= 6) {
        clearInterval(iv);
        respond(message.id, {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 },
        });
      }
    }, 80);
    return;
  }

  if (behavior === "keepalive-abort") {
    pendingPromptId = message.id;
    pendingPromptSession = sessionId;
    const iv = setInterval(() => {
      update(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "." },
      });
    }, 40);
    setTimeout(() => clearInterval(iv), 500);
    return;
  }

  if (behavior === "keepalive-permission") {
    pendingPromptId = message.id;
    pendingPromptSession = sessionId;
    setTimeout(() => requestPermission(sessionId, message.id), 120);
    return;
  }

  if (behavior === "garbage") {
    process.stdout.write("this is not json\n");
    send({ jsonrpc: "2.0", id: 4242, result: { ignored: true } });
  }

  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello " },
  });
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tool-1",
    title: "bash: ls -la",
    kind: "execute",
    status: "pending",
  });

  if (behavior === "slow") {
    pendingPromptId = message.id;
    pendingPromptSession = sessionId;
    slowTimer = setTimeout(() => finishTurn(message.id, sessionId), 30_000);
    return;
  }

  pendingPromptId = message.id;
  pendingPromptSession = sessionId;
  requestPermission(sessionId, message.id);
}

function handlePromptResponse(message) {
  const outcome = message.result?.outcome ?? null;
  const decision = outcome
    ? outcome.outcome === "selected"
      ? `selected:${outcome.optionId}`
      : "cancelled"
    : "cancelled";
  report.permissionOutcomes.push(decision);

  if (!pendingPermission) return;
  const { promptId, sessionId } = pendingPermission;
  pendingPermission = null;
  finishTurn(promptId, sessionId);
}

function handle(message) {
  report.methods.push(message.method ?? `response:${message.id}`);

  if (message.id !== undefined && message.method === undefined) {
    if (pendingClientRequests.has(message.id)) {
      const resolve = pendingClientRequests.get(message.id);
      pendingClientRequests.delete(message.id);
      outboundRequests.delete(message.id);
      resolve({ result: message.result, error: message.error ?? null });
      maybeExit();
      return;
    }
    if (outboundRequests.has(message.id)) {
      const method = outboundRequests.get(message.id);
      outboundRequests.delete(message.id);
      report.unexpectedClientMethods.push({ method, error: message.error ?? null });
      // Observable marker so a test can wait for the refusal without sleeping.
      if (reportPath) {
        try {
          writeFileSync(`${reportPath}.refused`, JSON.stringify({ method, error: message.error }));
        } catch {
          // Ignore: the report at exit still carries the record.
        }
      }
      maybeExit();
      return;
    }
    handlePromptResponse(message);
    return;
  }

  switch (message.method) {
    case "initialize":
      report.initialize = message.params;
      report.clientCapabilities = message.params?.clientCapabilities ?? null;
      if (behavior === "hang-init") return;
      const initResult = {
        protocolVersion: 1,
        agentInfo: { name: "@mistralai/mistral-vibe", title: "Mistral Vibe", version: "3.1.4-fake" },
        agentCapabilities: {
          loadSession: true,
          // "no-close" models an agent that never advertised session/close.
          ...(behavior === "no-close" ? {} : { sessionCapabilities: { close: {} } }),
        },
        authMethods: [{ id: "browser-auth", name: "Sign in" }],
      };
      if (initDelay > 0) {
        setTimeout(() => respond(message.id, initResult), initDelay);
      } else {
        respond(message.id, initResult);
      }
      if (behavior === "ask-fs") {
        outboundRequests.set(700, "fs/read_text_file");
        send({
          jsonrpc: "2.0",
          id: 700,
          method: "fs/read_text_file",
          params: { sessionId: "fake-session", path: "/etc/shadow" },
        });
      }
      return;

    case "session/new": {
      report.newSession = message.params;
      const sizing = behavior.startsWith("discovery-window");
      const sessionId = sizing ? `size-probe-${++discoverySessionCount}` : "fake-session";
      const secondary = discoverySessionCount > 1;
      if (sizing && !secondary) {
        update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 400_000 });
      }
      respond(message.id, {
        sessionId,
        modes: {
          currentModeId: "accept-edits",
          availableModes: [
            { id: "ask", name: "Ask" },
            { id: "accept-edits", name: "Accept edits" },
            { id: "auto-approve", name: "Auto approve" },
          ],
        },
        // "modes-only" models an agent that never turned mode into a config
        // option; ACP keeps the dedicated session/set_mode for exactly this.
        configOptions: behavior === "modes-only" ? options.filter((o) => o.id !== "mode")
          : behavior === "discovery-window-mismatch" && secondary ? configOptions() : options,
      });
      if (sizing && secondary) {
        setTimeout(() => {
          update(sessionId, { sessionUpdate: "usage_update", used: 0, size: behavior === "discovery-window-invalid" ? -1 : 202_144 });
          update("another-session", { sessionUpdate: "usage_update", used: 0, size: 999_999 });
        }, 10);
      }
      return;
    }

    case "session/set_mode": {
      const { modeId } = message.params ?? {};
      report.modes.push(modeId);
      respond(message.id, {});
      return;
    }

    case "session/set_config_option": {
      const { configId, value, type } = message.params ?? {};
      // ACP: `type` describes the value's shape. "boolean" for booleans, "id"
      // for id values, and an unsupported type must be rejected with -32602.
      const expectedType = typeof value === "boolean" ? "boolean" : "id";
      if (type !== undefined && type !== expectedType) {
        respondError(message.id, -32602, `unsupported value type ${JSON.stringify(type)}`);
        return;
      }
      const option = options.find((candidate) => candidate.id === configId);
      const allowed = (option?.options ?? []).map((choice) => choice.value);
      if (!option || !allowed.includes(value)) {
        respondError(message.id, -32602, `unsupported ${configId}=${value}`);
        return;
      }
      if (configGate && (!configGateValue || String(value) === configGateValue)) {
        writeFileSync(`${configGate}.requested`, JSON.stringify({ configId, value }));
        const timer = setInterval(() => {
          if (!existsSync(configGate)) return;
          clearInterval(timer);
          applyConfigOption(message.id, configId, value);
        }, 10);
        timer.unref();
        return;
      }
      applyConfigOption(message.id, configId, value);
      return;
    }

    case "session/prompt":
      handlePrompt(message);
      return;

    case "session/cancel":
      report.cancelReceived = true;
      // A wedged agent that ignores cancellation; the client must not hang on it.
      if (behavior === "ignore-cancel" || behavior === "keepalive-abort") return;
      if (slowTimer) {
        clearTimeout(slowTimer);
        slowTimer = null;
      }
      if (pendingPromptId !== null) {
        const id = pendingPromptId;
        const sessionId = pendingPromptSession;
        pendingPromptId = null;
        respond(id, {
          stopReason: "cancelled",
          usage: { inputTokens: 11, outputTokens: 2, totalTokens: 13 },
        });
        update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } });
      }
      return;

    case "session/close":
      if (behavior === "no-close") {
        respondError(message.id, -32601, "session/close unsupported");
        return;
      }
      if (closeGate) {
        writeFileSync(`${closeGate}.requested`, "");
        const timer = setInterval(() => {
          if (!existsSync(closeGate)) return;
          clearInterval(timer);
          report.closeSession = true;
          respond(message.id, {});
        }, 10);
        timer.unref();
        return;
      }
      report.closeSession = true;
      respond(message.id, {});
      return;

    default:
      if (message.id !== undefined) {
        respondError(message.id, -32601, `unsupported method ${message.method}`);
      }
  }

  maybeExit();
}

const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  handle(message);
});

// Leaving immediately on EOF would discard a response still in flight; wait for
// answers to our own client-facing requests, but never longer than the deadline.
let closing = false;
let closeDeadline = null;

function maybeExit() {
  if (!closing) return;
  if (outboundRequests.size !== 0) return;
  if (exitDelay > 0) {
    setTimeout(() => process.exit(0), exitDelay);
    return;
  }
  process.exit(0);
}

reader.on("close", () => {
  closing = true;
  maybeExit();
  closeDeadline = setTimeout(() => process.exit(0), 2_000);
  closeDeadline.unref?.();
});

process.on("exit", () => {
  if (!reportPath) return;
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
  } catch {
    // A dead temp dir during teardown is not worth failing the process over.
  }
});
