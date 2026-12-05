import { statSync } from "node:fs";
import { AcpAbortError, AcpClient, AcpTimeoutError } from "./acp-client.js";
import { piRetriesFailure } from "./retry.js";
import {
  AGENT_METHODS,
  readUsageMeta,
  supportsSessionClose,
  type AcpConfigOption,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpSessionNewResult,
  type AcpSessionUpdate,
  type AcpUsage,
} from "./protocol.js";

/** How this client answers Vibe's tool-permission requests. */
export type VibePermission = "deny" | "ask" | "approve";

export const VIBE_PERMISSIONS: readonly VibePermission[] = ["deny", "ask", "approve"];

const DEFAULT_TIMEOUT_MS = 900_000;
const MIN_TIMEOUT_MS = 1;
const MAX_TIMEOUT_MS = 3_600_000;
const TEXT_LIMIT = 60_000;
const THINKING_LIMIT = 12_000;
const PROGRESS_INTERVAL_MS = 120;
/** How often a silent turn still reports that it is alive. */
const HEARTBEAT_MS = 1_000;

// Which grants last for this session only. Vibe sends `allow_always` (one
// requirement pattern), `allow_session_exact`, and
// `allow_session_directory_recursive`; the permanent variants
// (`allow_always_permanent`, `allow_permanent_*`) rewrite the user's Vibe
// config and are never selected from an editor dialog. Narrowest first: a
// grant on one path must not silently widen to its directory.
const SESSION_GRANT_IDS = [
  "allow_session_exact",
  "allow_session_directory_recursive",
  "allow_always",
] as const;

/** What the agent is doing right now, for anything that wants to show it. */
export type VibeStage = "starting" | "thinking" | "replying" | "tools" | "done";

export interface VibeProgress {
  text: string;
  toolCalls: string[];
  usage?: AcpUsage;
  /**
   * The model's reasoning so far (bounded). Vibe streams it as
   * `agent_thought_chunk`; dropping it leaves the caller with nothing to show
   * while the model thinks, which reads as a hang.
   */
  thinking?: string;
  /** Number of reasoning chunks received (survives `thinking` truncation). */
  thoughts?: number;
  stage?: VibeStage;
  /** Milliseconds since the agent last sent any update. */
  silentMs?: number;
}

export interface VibeRunResult extends VibeProgress {
  sessionId?: string;
  stopReason: string;
  cancelled: boolean;
  agent?: { name?: string; version?: string };
  applied: { mode?: string; model?: string; thinking?: string };
  /** Options Vibe accepted but set to something other than what was requested. */
  adjusted?: VibeAdjustment[];
  thoughts: number;
  durationMs: number;
  truncated: boolean;
}

export interface VibeAdjustment {
  option: "mode" | "model" | "thinking";
  requested: string;
  applied: string;
}

export interface VibeRunOptions {
  cwd: string;
  prompt: string;
  /** Vibe approval policy (`ask`, `accept-edits`, `smart-approve`, `auto-approve`). */
  mode?: string;
  model?: string;
  thinking?: string;
  permission?: VibePermission;
  timeoutMs?: number;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  signal?: AbortSignal;
  /** Grace window for an agent to acknowledge a cancel. Defaults to 5s. */
  abortGraceMs?: number;
  onProgress?: (progress: VibeProgress) => void;
  /** Called for each permission request when `permission` is "ask". */
  confirm?: (request: { title: string; message: string }) => Promise<boolean>;
}

export interface VibeDoctorResult {
  agent?: { name?: string; version?: string; title?: string };
  protocolVersion: number;
  authMethods: string[];
  configOptions: AcpConfigOption[];
}

/**
 * Run one task through Vibe's own agent loop over ACP.
 *
 * The model calls belong to Vibe, not to Pi: this returns Vibe's token counts
 * in `usage` for reporting, deliberately not as Pi's `usage` field, so Pi's own
 * accounting never claims tokens it did not buy.
 */
export async function runVibeTask(options: VibeRunOptions): Promise<VibeRunResult> {
  assertDirectory(options.cwd);
  const startedAt = Date.now();
  const permission = options.permission ?? "deny";
  const timeoutMs = clampTimeout(options.timeoutMs);
  const clientName = options.clientName ?? process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi";

  let text = "";
  let textTruncated = false;
  let thinking = "";
  let thoughts = 0;
  let stage: VibeStage = "starting";
  let usage: AcpUsage | undefined;
  const toolCalls: string[] = [];
  const toolTitles = new Map<string, string>();
  let lastProgressAt = 0;
  let lastUpdateAt = Date.now();

  let client: AcpClient | undefined;
  const hooks = {
    sessionId: () => sessionId,
    toolTitle: (id: string) => toolTitles.get(id),
    onUpdate: (update: AcpSessionUpdate) => {
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const chunk = sanitize(update.content?.text ?? "");
        if (!chunk) return;
        stage = "replying";
        lastUpdateAt = Date.now();
        if (text.length < TEXT_LIMIT) {
          text += chunk;
          if (text.length > TEXT_LIMIT) {
            text = text.slice(0, TEXT_LIMIT);
            textTruncated = true;
          }
        } else {
          textTruncated = true;
        }
        emit();
        return;
      }
      if (kind === "agent_thought_chunk") {
        const chunk = sanitize(update.content?.text ?? "");
        if (!chunk) return;
        stage = "thinking";
        lastUpdateAt = Date.now();
        thoughts += 1;
        if (thinking.length < THINKING_LIMIT) {
          thinking += chunk;
          if (thinking.length > THINKING_LIMIT) {
            thinking = thinking.slice(thinking.length - THINKING_LIMIT);
          }
        }
        // Reasoning is the only thing arriving for seconds at a time early in a
        // turn, so it has to count as progress on its own.
        emit();
        return;
      }
      if (kind === "tool_call" || kind === "tool_call_update") {
        const title = sanitize(update.title ?? "").trim();
        if (title && update.toolCallId) toolTitles.set(update.toolCallId, title);
        stage = "tools";
        lastUpdateAt = Date.now();
        if (title && !toolCalls.includes(title)) {
          toolCalls.push(title);
          emit();
        }
        return;
      }
      if (kind === "usage_update") {
        const meta = readUsageMeta(update);
        if (meta) {
          // Some agents report counts without a total; keep the report instead of
          // discarding it.
          usage = mergeUsage(usage, {
            inputTokens: meta.promptTokens,
            outputTokens: meta.completionTokens,
            totalTokens: meta.totalTokens,
            cachedReadTokens: meta.cachedTokens,
          });
        }
        return;
      }
    },
  };

  function emit(force = false): void {
    if (!options.onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressAt < PROGRESS_INTERVAL_MS) return;
    lastProgressAt = now;
    options.onProgress({
      text,
      toolCalls: [...toolCalls],
      usage,
      thinking,
      thoughts,
      stage,
      silentMs: now - lastUpdateAt,
    });
  }

  // Announce the turn before the agent handshake, which costs seconds on a cold
  // start, and keep reporting while the agent is quiet: silence is the failure
  // the caller actually feels, and it is indistinguishable from a hang.
  emit(true);
  // The announce is not content: the first real update must not be throttled
  // away behind it, or a fast turn reports "starting" and then nothing.
  lastProgressAt = 0;

  let sessionId: string | undefined;
  let agent: VibeRunResult["agent"];
  let applied: VibeRunResult["applied"] = {};
  let adjusted: VibeAdjustment[] = [];
  let authMethodCount = 0;
  let closeSupported = false;

  try {
    // Already cancelled: report it without starting an agent just to kill it.
    if (options.signal?.aborted) throw new AcpAbortError("initialize");
    client = createClient(options, permission, hooks);
    const init = await client.initialize(
      {
        name: clientName,
        title: "Pi",
        version: options.clientVersion ?? "unknown",
      },
      { signal: options.signal },
    );
    agent = { name: init.agentInfo?.name, version: init.agentInfo?.version };
    authMethodCount = init.authMethods?.length ?? 0;
    closeSupported = supportsSessionClose(init);

    const session: AcpSessionNewResult = await client.newSession(options.cwd, {
      signal: options.signal,
    });
    sessionId = session.sessionId;

    ({ applied, adjusted } = await applyConfig(
      client,
      session,
      {
        mode: options.mode,
        model: options.model,
        thinking: options.thinking,
      },
      { signal: options.signal },
    ));

    let stopReason = "end_turn";
    let cancelled = false;
    // Cumulative counters as they stood before this prompt, so a per-turn
    // result can be folded onto them when no newer report arrives.
    const usageBeforePrompt = usage;
    const heartbeat = options.onProgress
      ? setInterval(() => emit(true), HEARTBEAT_MS)
      : undefined;
    heartbeat?.unref();
    try {
      const result = await client.prompt(sessionId, options.prompt, {
        signal: options.signal,
        timeoutMs,
      });
      stopReason = result.stopReason ?? "end_turn";
      cancelled = stopReason === "cancelled";
      // The prompt result's usage covers this turn; the counters seen during it
      // are session-cumulative. Reconcile rather than merge the two shapes.
      usage = reconcileTurnUsage(usageBeforePrompt, usage, result.usage ?? undefined).cumulative;
    } catch (error) {
      if (!(error instanceof AcpAbortError)) throw error;
      stopReason = "cancelled";
      cancelled = true;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
    }

    return {
      text: text.trim(),
      toolCalls,
      usage,
      thinking,
      thoughts,
      stage: "done",
      silentMs: Date.now() - lastUpdateAt,
      sessionId,
      stopReason,
      cancelled,
      agent,
      applied,
      adjusted: adjusted.length ? adjusted : undefined,
      durationMs: Date.now() - startedAt,
      truncated: textTruncated,
    };
  } catch (error) {
    // A cancel before the turn starts has no text or stop reason to report, but
    // it is still a cancellation, not a failure.
    if (error instanceof AcpAbortError) {
      return {
        text: text.trim(),
        toolCalls,
        usage,
        thinking,
        thoughts,
        stage: "done",
        silentMs: Date.now() - lastUpdateAt,
        sessionId,
        stopReason: "cancelled",
        cancelled: true,
        agent,
        applied,
        adjusted: adjusted.length ? adjusted : undefined,
        durationMs: Date.now() - startedAt,
        truncated: textTruncated,
      };
    }
    // Startup failures (missing binary, no session, a refused option) deserve
    // the same translated message as a failed turn.
    throw explainTurnError(error, authMethodCount, {
      stage,
      silentMs: Date.now() - lastUpdateAt,
    });
  } finally {
    // A stuck close must not delay delivery of the result, error, or cancellation.
    if (client) scheduleTeardown(client, closeSupported ? sessionId : undefined);
  }
}

/** Read Vibe's identity, auth methods, and session options without a prompt. */
export async function readVibeDoctor(
  options: Pick<VibeRunOptions, "cwd" | "command" | "args" | "env" | "clientName" | "clientVersion">,
): Promise<VibeDoctorResult> {
  assertDirectory(options.cwd);

  let client: AcpClient | undefined;
  let sessionId: string | undefined;
  let closeSupported = false;
  let authMethodCount = 0;
  try {
    client = new AcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
    });
    const init = await client.initialize({
      name: options.clientName ?? "pi",
      title: "Pi",
      version: options.clientVersion ?? "unknown",
    });
    closeSupported = supportsSessionClose(init);
    authMethodCount = init.authMethods?.length ?? 0;
    const session = await client.newSession(options.cwd);
    sessionId = session.sessionId;
    return {
      agent: {
        name: init.agentInfo?.name,
        title: init.agentInfo?.title,
        version: init.agentInfo?.version,
      },
      protocolVersion: init.protocolVersion,
      authMethods: (init.authMethods ?? []).map((method) => method.id),
      configOptions: session.configOptions ?? [],
    };
  } catch (error) {
    // Same translation as a run: a missing binary needs the install hint here too.
    throw explainTurnError(error, authMethodCount);
  } finally {
    if (sessionId && closeSupported) {
      await client?.closeSession(sessionId).catch(() => undefined);
    }
    await client?.dispose();
  }
}

/** A missing cwd makes spawn fail with ENOENT, which reads as a missing binary. */
export function assertDirectory(cwd: string): void {
  try {
    if (statSync(cwd).isDirectory()) return;
  } catch {
    throw new VibeAcpError(`working directory "${cwd}" does not exist`);
  }
  throw new VibeAcpError(`working directory "${cwd}" is not a directory`);
}

function createClient(
  options: VibeRunOptions,
  permission: VibePermission,
  hooks: {
    sessionId: () => string | undefined;
    toolTitle: (id: string) => string | undefined;
    onUpdate: (update: AcpSessionUpdate) => void;
  },
): AcpClient {
  return new AcpClient({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    abortGraceMs: options.abortGraceMs,
    onSessionUpdate: (sessionId, update) => {
      if (sessionId === hooks.sessionId()) hooks.onUpdate(update);
    },
    onPermissionRequest: (request) => {
      if (!request?.sessionId || request.sessionId !== hooks.sessionId() || options.signal?.aborted) {
        return { outcome: "cancelled" };
      }
      return decidePermission(request, permission, options.confirm, hooks.toolTitle, options.signal);
    },
  });
}

export async function decidePermission(
  request: AcpPermissionRequest,
  permission: VibePermission,
  confirm: VibeRunOptions["confirm"],
  toolTitle: (id: string) => string | undefined,
  signal?: AbortSignal,
): Promise<AcpPermissionOutcome> {
  if (permission === "deny") return { outcome: "cancelled" };

  const options = request.options ?? [];
  // Prefer a session grant over a once-only one. Vibe remembers the pattern a
  // session grant covers, so approving an action stops the next one from
  // asking; the dialog names that scope instead of promising "once".
  const grant = pickSessionGrant(options);
  const allow = grant ?? options.find((option) => option.kind === "allow_once");
  if (!allow) return { outcome: "cancelled" };

  if (permission === "approve") {
    return { outcome: "selected", optionId: allow.optionId };
  }

  if (!confirm) return { outcome: "cancelled" };
  const call = request.toolCall;
  const title = sanitize(call?.title ?? "").trim() ||
    (call?.toolCallId && toolTitle(call.toolCallId));
  if (!title) return { outcome: "cancelled" };
  // Vibe sends the request with only a toolCallId, so the concrete pattern it
  // wants ("outside workdir (/etc/hostname)") only exists in the option's
  // metadata. Show it: it is what the approval actually covers.
  const scope = grant
    ? `Approve for the rest of this session? ("${sanitize(grant.name ?? grant.optionId)}")`
    : "Approve once?";
  const approved = await confirm({
    title: "Vibe wants to act",
    message: [title, ...permissionLabels(allow), scope].join("\n\n"),
  });
  return approved && !signal?.aborted
    ? { outcome: "selected", optionId: allow.optionId }
    : { outcome: "cancelled" };
}

function pickSessionGrant(
  options: readonly AcpPermissionOption[],
): AcpPermissionOption | undefined {
  for (const id of SESSION_GRANT_IDS) {
    const match = options.find((option) => option.optionId === id);
    if (match) return match;
  }
  return undefined;
}

function permissionLabels(option: AcpPermissionOption): string[] {
  return (option._meta?.required_permissions ?? [])
    .map((requirement) => sanitize(requirement.label ?? "").trim())
    .filter((label) => label.length > 0);
}

export async function applyConfig(
  client: AcpClient,
  session: AcpSessionNewResult,
  wanted: { mode?: string; model?: string; thinking?: string },
  requestOptions: { signal?: AbortSignal } = {},
): Promise<{ applied: VibeRunResult["applied"]; adjusted: VibeAdjustment[] }> {
  const applied: VibeRunResult["applied"] = {};
  const adjusted: VibeAdjustment[] = [];
  const updates: Array<[VibeAdjustment["option"], string]> = [];
  if (wanted.mode) updates.push(["mode", wanted.mode]);
  if (wanted.model) updates.push(["model", wanted.model]);
  if (wanted.thinking) updates.push(["thinking", wanted.thinking]);

  let configOptions = session.configOptions ?? [];
  const modes = session.modes?.availableModes ?? [];

  for (const [id, value] of updates) {
    const option = configOptions.find((candidate) => candidate.id === id);
    // Mode has two homes in ACP: a `mode` config option (what Vibe exposes), or
    // the dedicated session/set_mode + modes list. Route to whichever exists.
    const viaSessionMode = id === "mode" && !option && modes.length > 0;
    const allowed = viaSessionMode
      ? modes.map((mode) => mode.id)
      : (option?.options ?? []).map((choice) => choice.value);

    if (allowed.length > 0 && !allowed.includes(value)) {
      throw new VibeAcpError(
        `vibe has no ${id} "${value}"; available: ${allowed.join(", ")}`,
      );
    }

    if (viaSessionMode) {
      await client.setSessionMode(session.sessionId, value, requestOptions);
      applied[id] = value;
    } else {
      const result = await client.setConfigOption(
        session.sessionId,
        id,
        value,
        requestOptions,
      );
      if (result) configOptions = result;
      // The agent may adjust the value it accepted; its response is authoritative,
      // so report what actually stuck rather than what was asked for, and record
      // the difference so the caller can say so.
      const confirmed = result?.find((candidate) => candidate.id === id)?.currentValue;
      const actual = typeof confirmed === "string" ? confirmed : value;
      applied[id] = actual;
      if (actual !== value) adjusted.push({ option: id, requested: value, applied: actual });
    }
  }

  return { applied, adjusted };
}

/**
 * Usage arrives as reports carrying a total, per-side counts, or both. Vibe's are
 * session-cumulative, so the newest per-side counts win; fields a report omits
 * keep their last value, and the total never shrinks.
 *
 * Use this only for cumulative counters (`usage_update` meta). A prompt result
 * carries this turn alone — see {@link reconcileTurnUsage}.
 */
export function mergeUsage(
  previous: AcpUsage | undefined,
  next: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    cachedReadTokens?: number;
  },
): AcpUsage | undefined {
  const inputTokens = next.inputTokens ?? previous?.inputTokens ?? 0;
  const outputTokens = next.outputTokens ?? previous?.outputTokens ?? 0;
  const totalTokens = Math.max(
    next.totalTokens ?? 0,
    inputTokens + outputTokens,
    previous?.totalTokens ?? 0,
  );
  if (!totalTokens) return previous;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedReadTokens: next.cachedReadTokens ?? previous?.cachedReadTokens,
  };
}

/** Sum two cumulative-counter shaped values, field by field. */
export function addUsage(
  base: AcpUsage | undefined,
  delta: AcpUsage | undefined,
): AcpUsage | undefined {
  if (!base) return delta ? { ...delta } : undefined;
  if (!delta) return { ...base };
  const inputTokens = base.inputTokens + delta.inputTokens;
  const outputTokens = base.outputTokens + delta.outputTokens;
  const totalTokens = Math.max(base.totalTokens + delta.totalTokens, inputTokens + outputTokens);
  const cached = base.cachedReadTokens !== undefined || delta.cachedReadTokens !== undefined
    ? (base.cachedReadTokens ?? 0) + (delta.cachedReadTokens ?? 0)
    : undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cached !== undefined ? { cachedReadTokens: cached } : {}),
  };
}

/**
 * Compute per-turn token usage from session-cumulative usage counters.
 *
 * Counters can shrink when a session is reloaded or a slash command re-baselines
 * them, so every subtraction clamps at zero.
 */
export function subtractUsage(
  current: AcpUsage | undefined,
  previous: AcpUsage | undefined,
): AcpUsage | undefined {
  if (!current) return undefined;
  if (!previous) return { ...current };

  const inputTokens = Math.max(0, current.inputTokens - previous.inputTokens);
  const outputTokens = Math.max(0, current.outputTokens - previous.outputTokens);
  const cachedReadTokens = current.cachedReadTokens !== undefined
    ? Math.max(0, current.cachedReadTokens - (previous.cachedReadTokens ?? 0))
    : undefined;
  const totalTokens = Math.max(
    0,
    current.totalTokens - previous.totalTokens,
    inputTokens + outputTokens,
  );
  if (!totalTokens && !inputTokens && !outputTokens) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
  };
}

/** One turn's usage, split by the question each number answers. */
export interface ReconciledUsage {
  /** Session-cumulative counters including this turn. */
  cumulative?: AcpUsage;
  /** What this turn alone spent. */
  perTurn?: AcpUsage;
}

function sameCounters(a: AcpUsage, b: AcpUsage): boolean {
  return a.inputTokens === b.inputTokens
    && a.outputTokens === b.outputTokens
    && a.totalTokens === b.totalTokens;
}

/**
 * Reconcile a prompt result with the session-cumulative counters.
 *
 * ACP documents `PromptResponse.usage` as *this turn*, and `vibe-acp` 3.2.0
 * reports it that way: a delta over the counters taken when the prompt arrived
 * (mistralai/mistral-vibe#1447). 3.1.x echoed the session totals instead. The
 * `usage_update` counter meta is cumulative in both.
 *
 * Treating the result as a total is what breaks second turns: the delta is
 * smaller than the cumulative counters, so merging it replaces the input and
 * output counts with this turn's spend and then subtracting the previous turn
 * reports zero tokens spent.
 *
 * @param baseline counters before the turn started
 * @param reported newest cumulative counters seen during the turn
 * @param promptUsage the prompt result's usage, per the ACP contract
 */
export function reconcileTurnUsage(
  baseline: AcpUsage | undefined,
  reported: AcpUsage | undefined,
  promptUsage: AcpUsage | undefined,
): ReconciledUsage {
  const snapshot = reported ?? baseline;
  const advanced = snapshot !== undefined && !(baseline !== undefined && sameCounters(snapshot, baseline));
  // An older agent echoes the totals verbatim, and those can only be recognised
  // once counters newer than the baseline arrived. Without them the result is
  // this turn's own spend by the ACP contract — and an agent that echoed its
  // totals without advancing them spent nothing to add.
  const echoedTotals = advanced
    && promptUsage !== undefined
    && snapshot !== undefined
    && sameCounters(promptUsage, snapshot);

  if (!promptUsage) {
    return {
      cumulative: snapshot,
      perTurn: advanced ? subtractUsage(snapshot, baseline) : undefined,
    };
  }

  if (echoedTotals) {
    const cumulative = mergeUsage(snapshot, promptUsage);
    return { cumulative, perTurn: subtractUsage(cumulative, baseline) };
  }

  const cumulative = advanced ? snapshot : addUsage(baseline, promptUsage);
  return { cumulative, perTurn: { ...promptUsage } };
}

/** Failure with a message written for the model and the user, not a stack trace. */
export class VibeAcpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VibeAcpError";
  }
}

/** What a failed turn had been doing, and whether the agent already owns it. */
export interface TurnErrorContext {
  /** The agent stage last reported, named in the message. */
  stage?: string;
  /** How long the agent had said nothing. */
  silentMs?: number;
  /**
   * A `session/prompt` for this turn had already been written to the agent.
   *
   * Delivery is unknown, not acknowledged: the request may have reached the
   * agent, which can write files or run commands of its own without reporting
   * anything first. Silence is no evidence that nothing happened, so replaying
   * the turn could repeat work that already took effect.
   */
  dispatched?: boolean;
}

/**
 * Why a failed turn whose prompt was already sent is never replayed.
 *
 * It states what the silence hides instead of restating the underlying error,
 * whose text can contain the very words Pi reads as transient ("connection
 * lost", "terminated", "EPIPE"): a replay is only refused if Pi can see the
 * refusal.
 */
const NOT_REPLAYED_NOTE =
  "This turn had already been sent to the agent, so it is not retried automatically: " +
  "the agent may already have run its own tools, and a replay would repeat that work. " +
  "Check the reply above, and ask again if it is incomplete.";

/**
 * The fallback for a turn that failed after its prompt was sent.
 *
 * The text is fixed apart from how long the agent had been quiet: `stage` and
 * the underlying error are both untrusted strings that can carry a retryable
 * word, and this message only refuses a replay if Pi reads it that way.
 */
function alreadyDispatched(context: TurnErrorContext): string {
  const quiet =
    context.silentMs !== undefined && context.silentMs > 0
      ? ` after ${formatSilence(context.silentMs)} without an update from the agent`
      : "";
  return `vibe-acp failed${quiet}. It is not retried automatically: ` +
    "the agent may already have run its own tools, and a replay would repeat that work. " +
    "Check the reply above, and ask again if it is incomplete.";
}

/** The message for any failure, before deciding what Pi may do with it. */
function describeFailure(error: unknown, authMethodCount: number, context: TurnErrorContext): string {
  if (error instanceof AcpTimeoutError) {
    switch (error.method) {
      case AGENT_METHODS.initialize:
      case AGENT_METHODS.newSession:
        return `${error.message}. Vibe startup stalled before the prompt was sent.`;
      case AGENT_METHODS.setConfigOption:
      case AGENT_METHODS.setSessionMode:
        return `${error.message}. Vibe did not finish applying its session settings.`;
      case AGENT_METHODS.prompt:
        if (error.kind === "hard-cap") {
          return `${error.message}. Retry with a smaller task.`;
        }
        break;
      default:
        return error.message;
    }
    // A deadline that fires after total silence is not a long task: nothing came
    // back at all. Saying which one it was is the difference between waiting for
    // a slow model and killing a stuck process.
    const silent = context.silentMs;
    const quiet =
      silent !== undefined && silent > 0
        ? ` (no update from the agent for ${formatSilence(silent)}` +
          (context.stage ? ` after ${context.stage}` : "") +
          ")"
        : "";
    return (
      `${error.message}${quiet}. Nothing is coming from vibe-acp: stop the turn and retry. ` +
      "If the agent legitimately pauses longer between updates, raise timeoutSeconds."
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT|not found/i.test(message)) {
    return (
      `vibe-acp is not installed or not on PATH (${message}). Install Mistral Vibe ` +
      "(uv tool install mistral-vibe) or point VIBE_ACP_BIN at the binary."
    );
  }
  if (/auth|api key|sign in|credential|401/i.test(message)) {
    return (
      `${message}. Vibe is not signed in: run "vibe --setup" once, or export MISTRAL_API_KEY.` +
      (authMethodCount > 0 ? ` (agent advertised auth methods: ${authMethodCount})` : "")
    );
  }
  return message;
}

/**
 * The message Pi sees for a failed turn.
 *
 * Before a prompt is sent, the message is the plain explanation and Pi's own
 * classifier decides what happens to it. Once the request may have reached the
 * agent, a replay is never allowed, so the message is kept only while it stays
 * final — including an error that was already explained further in, which would
 * otherwise carry its own wording past this guard.
 */
export function explainTurnError(
  error: unknown,
  authMethodCount: number,
  context: TurnErrorContext = {},
): Error {
  const alreadyExplained = error instanceof VibeAcpError;
  const message = alreadyExplained
    ? error.message
    : describeFailure(error, authMethodCount, context);
  if (!context.dispatched) {
    return alreadyExplained ? error : new VibeAcpError(message);
  }
  const explained = `${message} ${NOT_REPLAYED_NOTE}`;
  return new VibeAcpError(piRetriesFailure(explained) ? alreadyDispatched(context) : explained);
}

/** Tracks one-shot agents through session close and process disposal. */
const pendingTeardowns = new Set<Promise<void>>();

function scheduleTeardown(client: AcpClient, sessionId?: string): void {
  const task = (async () => {
    try {
      if (sessionId) await client.closeSession(sessionId);
    } finally {
      await client.dispose();
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      pendingTeardowns.delete(task);
    });
  pendingTeardowns.add(task);
}

/** Wait for agents whose shutdown a finished run deferred. */
export async function flushVibeTeardowns(): Promise<void> {
  while (pendingTeardowns.size > 0) {
    await Promise.all([...pendingTeardowns]);
  }
}

/** Floor lives in the tool schema (5s); this only guards against nonsense. */function clampTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(timeoutMs)));
}

// Two escape families matter in practice: OSC (`ESC ] … BEL/ST`, used for
// titles and hyperlinks) and CSI (`ESC [ params final`). Anything else is
// handled by the control-character strip in stripAnsi().
const ANSI_PATTERN =
  /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]/g;

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(ANSI_PATTERN, "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function sanitize(text: string): string {
  return stripAnsi(text);
}

/** `12s`, `3m20s` — for saying how long an agent has been quiet. */
function formatSilence(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
}
