import { createHash } from "node:crypto";
import type { AssistantMessage, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { AcpAbortError, AcpClient, AcpTimeoutError, resolveCommand } from "./acp-client.js";
import {
  planClientRequest,
  settleClientResult,
  TerminalRegistry,
  type ParkedCall,
} from "./client-bridge.js";
import {
  CLIENT_METHODS,
  readUsageMeta,
  supportsSessionClose,
  type AcpClientCapabilities,
  type AcpConfigOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionMode,
  type AcpSessionUpdate,
  type AcpUsage,
} from "./protocol.js";
import {
  applyConfig,
  assertDirectory,
  decidePermission,
  explainTurnError,
  mergeUsage,
  reconcileTurnUsage,
  stripAnsi,
  type VibePermission,
} from "./vibe.js";
import { formatDuration } from "./render.js";
import { debugLog } from "./debug.js";

export interface ConversationSyncState {
  systemPrompt: string;
  syncedInputCount: number;
  syncedInputFingerprint: string;
  syncedAssistantFingerprint: string;
}

export interface VibeProviderTurnOptions {
  cwd: string;
  messages: readonly Message[];
  systemPrompt?: string;
  model: string;
  thinking?: string;
  mode?: string;
  permission: VibePermission;
  /**
   * Client tools to delegate to Pi. Derived from the Pi tools actually present,
   * so an agent never hands us work this session cannot execute.
   */
  capabilities?: AcpClientCapabilities;
  timeoutMs?: number;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  signal?: AbortSignal;
  abortGraceMs?: number;
  confirm?: (request: { title: string; message: string }) => Promise<boolean>;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolActivity?: (title: string) => void;
  /**
   * Called while the agent is silent, so a caller can show that time is passing.
   * A turn that stops talking is indistinguishable from a hung process, and the
   * only deadline is minutes away, so silence has to be reported.
   */
  onIdle?: (silentMs: number) => void;
  /** How long a silence lasts before `onIdle` fires. Defaults to 10s. */
  idleReportMs?: number;
  /**
   * How long a parked action may wait on Pi before it is failed and the worker
   * dropped. Defaults to `PARKED_CALL_TIMEOUT_MS`; 0 disables the deadline.
   */
  parkedCallMs?: number;
}

export interface VibeProviderTurnResult {
  sessionId: string;
  stopReason: string;
  cancelled: boolean;
  reusedSession: boolean;
  text: string;
  thinking: string;
  usageDelta?: AcpUsage;
  /** Vibe's latest context occupancy for this turn, not model-call spend. */
  contextTokens?: number;
  cumulativeUsage?: AcpUsage;
  applied: { mode?: string; model?: string; thinking?: string };
  /**
   * Actions this session asked Pi to perform. When present the turn yields no
   * answer: Pi runs them and its tool results resume the same Vibe turn.
   */
  parks?: ParkedCall[];
  commitSync: (assistantMessage: AssistantMessage) => void;
}

export interface WarmSessionInfo {
  sessionId: string;
  cwd: string;
  applied: { mode?: string; model?: string; thinking?: string };
  cumulativeUsage?: AcpUsage;
}

/**
 * Why a turn kept the warm session it found, or rebuilt it.
 *
 * A rebuild costs a handshake (spawn, `initialize`, `session/new`) and loses the
 * agent's prompt cache, so the reason it happened is worth keeping: the status
 * bar is overwritten by the next update and the agent's frames are gone once
 * consumed.
 *
 * This is a report about a decision the session code already made. It never
 * drives one: the reuse predicate and the rebuild rule below are the existing
 * ones, unchanged.
 */
export type SessionDecisionReason =
  /** Pi's tool results resumed a turn that was parked on a delegated action. */
  | "resumed"
  /** The transcript continued the warm conversation; only the delta was sent. */
  | "reused"
  /** A prewarmed agent that had never been prompted was adopted as-is. */
  | "adopted"
  /** Nothing was warm for this workspace, so the agent had to be opened. */
  | "cold-start"
  /** Warm session, but the conversation no longer continues it. */
  | "transcript-divergence"
  /** Pi's client tool set changed, which can only be negotiated at `initialize`. */
  | "capabilities-changed"
  /** A parked turn was cancelled because Pi never reported its action's result. */
  | "abandoned-prompt"
  /** The worker was launched with a different profile. */
  | "launch-config-changed"
  /** The idle reaper closed the previous worker. */
  | "idle-expiry"
  /** Pi did not report a delegated action before the parked deadline. */
  | "parked-expiry"
  /** The new ACP session failed to open. */
  | "open-failed";

/** Why a turn's warm session was closed at the end of that turn. */
export type SessionDropReason = "cancelled" | "timeout" | "error";

export interface SessionDecision {
  reason: SessionDecisionReason;
  /**
   * One line of fixed diagnostic text. Never a prompt, a transcript message, an
   * environment value, an agent error, or a capability fingerprint: `/vibe`
   * output ends up in bug reports.
   */
  detail: string;
  /** True when the turn continued a conversation the agent already had. */
  reused: boolean;
  /** Epoch ms when the decision was made. */
  at: number;
  /** The ACP session this turn used, absent if none opened. */
  sessionId?: string;
  /** Set when this turn's session was closed afterwards, which the next turn inherits. */
  dropped?: SessionDropReason;
}

interface ActiveTurnCallbacks {
  onUpdate: (update: AcpSessionUpdate) => void;
  onPermission: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
}

interface WarmSession {
  client: AcpClient;
  sessionId: string;
  cwd: string;
  closeSupported: boolean;
  authMethodCount: number;
  configOptions: AcpConfigOption[];
  modes: AcpSessionMode[];
  /**
   * Model and thinking levels as persisted before this session touched them.
   * Vibe has no session-scoped model option, so applying one rewrites
   * `~/.vibe/config.toml`; this snapshot is restored on close.
   */
  initial?: { model?: string; thinking?: string };
  applied: { mode?: string; model?: string; thinking?: string };
  cumulativeUsage?: AcpUsage;
  sync?: ConversationSyncState;
  active?: ActiveTurnCallbacks;
  /** Fingerprint of the client tools this session was created with. */
  bridgeKey: string;
  /**
   * Fingerprint of how this agent was started. A warm session is a running
   * process: only a turn that would have spawned the same one may adopt it.
   */
  launchKey: string;
  terminals: TerminalRegistry;
  /** Shadow calls Pi has been asked to run and has not reported on yet. */
  parks: Map<string, ParkedCall>;
  /** Client-tool requests that arrived and still need a Pi tool call. */
  parkQueue: ParkedCall[];
  /** Resolvers waiting for the next park, so a turn can stop waiting on the agent. */
  parkWaiters: Array<() => void>;
  /**
   * The `session/prompt` request currently in flight, if any. It outlives a Pi
   * turn: a park ends that turn while Vibe is still working, and the tool result
   * arrives on a later one.
   */
  pending?: { abort: AbortController; settled: Promise<SettledPrompt> };
  /** When the agent last reported anything, so silence can be named. */
  lastUpdateAt: number;
  /** What it was last doing, for the same reason. */
  lastStage?: string;
  /** Reaper that closes a worker nothing is going to prompt. */
  idleReap?: NodeJS.Timeout;
  /** Deadline for parked calls waiting on Pi, separate from the prompt's clock. */
  parkedTimer?: NodeJS.Timeout;
  /** Terminal failure if the parked deadline elapsed while collecting actions. */
  parkedExpiry?: Error;
  /** This turn's parked deadline, so the deadline follows the caller's setting. */
  parkedCallMs?: number;
  /** Resumes the prompt's own inactivity deadline once Pi has answered. */
  resumePromptInactivity?: () => void;
}

type SettledPrompt =
  | { ok: true; result: AcpPromptResult }
  | { ok: false; error: unknown };

/** How long a turn waits for sibling parks before handing them to Pi together. */
const PARK_COLLECT_MS = 120;
/** Silence longer than this is reported as silence rather than as activity. */
const IDLE_REPORT_MS = 10_000;
const IDLE_POLL_MS = 500;

const DEFAULT_PROVIDER_TIMEOUT_MS = 900_000;

/**
 * Environment that decides *where* the agent starts from, not how it behaves.
 *
 * Deliberately not the whole environment: a warm session is already running,
 * and hashing every variable would rebuild it over changes that had their
 * effect at spawn time and cannot apply retroactively. These are the ones that
 * pick a different program or a different configuration for it.
 */
const LAUNCH_ENV_NAMES = ["PATH", "HOME", "XDG_CONFIG_HOME", "VIBE_HOME"] as const;

/**
 * Hard ceiling for a turn that delegates actions to Pi. Approvals and commands
 * make a single step arbitrarily long, so the inactivity deadline alone would
 * fire mid-thought; this bounds the whole prompt instead, whatever it is doing.
 */
const BRIDGED_PROMPT_MAX_MS = 2 * 60 * 60 * 1_000;
/**
 * Deadline for an action parked on Pi.
 *
 * It is deliberately not the prompt's inactivity deadline: Vibe is not silent,
 * it is blocked on us, and the wait may include a human approval. When it
 * expires the action fails and the worker is dropped rather than held forever,
 * so a lost Pi continuation cannot pin an agent process indefinitely.
 */
const PARKED_CALL_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a warm worker is kept with nothing to do. It costs 160-280 MB while
 * open, and `/model` can stay on Vibe for hours, so a worker that has not been
 * prompted for this long is closed through the ordinary disposal path.
 */
const DEFAULT_IDLE_REAP_MS = 15 * 60_000;

/** How a turn ended: an answer, or actions handed to Pi. */
type TurnBoundary =
  | { kind: "done"; stopReason: string; cancelled: boolean; usage?: AcpUsage }
  | { kind: "parked"; parks: ParkedCall[] };

/**
 * Manages warm `vibe-acp` sessions keyed by working directory so multi-turn Pi
 * conversations reuse Vibe's live session and only send incremental deltas.
 */
export class VibeSessionPool {
  /**
   * Warm sessions, one per workspace, with no cap on how many are retained.
   *
   * The idle reaper only closes a worker that owns no work. A count cap would
   * also need to choose among recently used workers without racing a new turn.
   * Teardown serializes restores within a workspace, not across workers sharing
   * the same Vibe configuration (including workers in other Pi processes).
   */
  private readonly sessions = new Map<string, WarmSession>();
  /** Per-workspace turn chain: one ACP session cannot serve two prompts at once. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Agents being opened ahead of a turn, so a request for the same cwd waits. */
  private readonly prewarming = new Map<string, { abort: AbortController; task: Promise<void> }>();
  /** Why the last turn in each workspace kept or rebuilt its session. */
  private readonly decisions = new Map<string, SessionDecision>();
  /**
   * Teardowns in flight, keyed by workspace.
   *
   * Disposal restores the model and thinking level this worker changed, and that
   * write goes to the user's `~/.vibe/config.toml` — one file shared by every
   * worker in that workspace. A new worker opened mid-restore reads the value the
   * old one is still putting back, so it would snapshot (and later restore) the
   * wrong default. Opening therefore waits for the teardown it would race, which
   * matters most for the background ones: an idle reap or a parked deadline
   * removes the session from the pool while the agent is still closing.
   */
  private readonly teardowns = new Map<string, Promise<void>>();
  /** How long a resident worker may sit idle before it is closed. 0 disables. */
  private readonly idleReapMs: number;

  constructor(options: { idleReapMs?: number } = {}) {
    this.idleReapMs = options.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
  }

  getStatus(cwd: string): WarmSessionInfo | undefined {
    const session = this.sessions.get(cwd);
    if (!session) return undefined;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      applied: { ...session.applied },
      cumulativeUsage: session.cumulativeUsage ? { ...session.cumulativeUsage } : undefined,
    };
  }

  /**
   * Why the last turn in this workspace reused or rebuilt its session.
   *
   * Kept per workspace rather than per session: the interesting case is usually
   * a rebuild, which leaves no warm session to ask.
   */
  getLastDecision(cwd: string): SessionDecision | undefined {
    const decision = this.decisions.get(cwd);
    if (!decision) return undefined;
    return { ...decision };
  }

  async reset(cwd?: string): Promise<void> {
    const warming = cwd === undefined ? [...this.prewarming.values()] : [this.prewarming.get(cwd)];
    const sessions = cwd === undefined ? [...this.sessions.values()] : [this.sessions.get(cwd)];
    if (cwd === undefined) {
      this.sessions.clear();
      this.decisions.clear();
    } else {
      this.sessions.delete(cwd);
      this.decisions.delete(cwd);
    }

    // Abort the handshake instead of leaving a child alive until its deadline.
    // Keep it tracked until teardown so a later turn cannot race its cleanup.
    for (const entry of warming) entry?.abort.abort();
    await Promise.all([
      ...warming.map((entry) => entry?.task),
      ...sessions.map((session) => session && this.teardown(session.cwd, session)),
    ]);
    // Background teardowns are not in `sessions` any more, but they still own the
    // persisted settings this workspace shares.
    await this.awaitTeardowns(cwd);
  }

  /**
   * Dispose a worker, chained behind any teardown already running for its
   * workspace so two workers never restore the same config file at once.
   */
  private teardown(cwd: string, session: WarmSession): Promise<void> {
    const previous = this.teardowns.get(cwd) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => disposeSession(session))
      .catch(() => undefined);
    this.teardowns.set(cwd, task);
    void task.then(() => {
      if (this.teardowns.get(cwd) === task) this.teardowns.delete(cwd);
    });
    return task;
  }

  /** Wait for teardowns still finishing: they restore the settings an open reads. */
  private async awaitTeardowns(cwd?: string): Promise<void> {
    const pending = cwd === undefined
      ? [...this.teardowns.values()]
      : [this.teardowns.get(cwd)].filter((task): task is Promise<void> => task !== undefined);
    await Promise.all(pending.map((task) => task.catch(() => undefined)));
  }

  /**
   * Keep a reaper armed for a worker that is resident in the pool.
   *
   * Without it, a session that is never switched away from stays open for the
   * life of the Pi session, holding 160-280 MB nothing is going to prompt. The
   * check runs on an interval rather than on a single "now I am idle" edge, so a
   * worker that becomes idle in the middle of a turn's life is still caught; a
   * check that finds work in flight re-arms instead of reaping.
   */
  private armIdleReap(cwd: string, session: WarmSession): void {
    clearIdleReap(session);
    if (this.idleReapMs <= 0) return;
    session.idleReap = setTimeout(() => {
      session.idleReap = undefined;
      // Reset, or replaced by another session for this workspace.
      if (this.sessions.get(cwd) !== session) return;
      if (this.ownsWork(cwd, session)) {
        this.armIdleReap(cwd, session);
        return;
      }
      debugLog("session.idle-reap", { cwd, sessionId: session.sessionId, idleMs: this.idleReapMs });
      this.recordDecision(cwd, {
        reason: "idle-expiry",
        detail: "the previous worker reached its idle limit",
        reused: false,
      });
      void this.dropSession(cwd, session);
    }, this.idleReapMs);
    session.idleReap.unref?.();
  }

  /**
   * Whether something still owns this worker.
   *
   * A parked turn counts: its prompt is waiting on Pi, and closing the agent
   * would drop the request Pi is about to answer. So does a queued turn or an
   * open handshake.
   */
  private ownsWork(cwd: string, session: WarmSession): boolean {
    return (
      session.pending !== undefined ||
      session.active !== undefined ||
      this.queues.has(cwd) ||
      this.prewarming.has(cwd)
    );
  }

  /**
   * Open the agent for a workspace before the first turn needs it.
   *
   * The handshake — spawn, `initialize`, `session/new`, first config write —
   * costs seconds and produces no output, and without this it lands entirely
   * inside the user's first turn. `session_start` and `model_select` know the
   * model before any prompt exists, which is the whole opportunity.
   *
   * Failures are swallowed: warming is an optimization, never a reason to
   * break a session.
   */
  prewarm(options: VibeProviderTurnOptions): Promise<void> {
    const cwd = options.cwd;
    const launchKey = describeLaunch(options);
    const existing = this.sessions.get(cwd);
    if (existing?.launchKey === launchKey) {
      debugLog("prewarm.skipped", { cwd, reason: "session-exists", model: options.model });
      return Promise.resolve();
    }
    // A queued or parked turn still owns this workspace. In particular, a
    // parked prompt is waiting on Pi even after its turn leaves the queue.
    if (this.queues.has(cwd) || existing?.pending) {
      debugLog("prewarm.skipped", { cwd, reason: "turn-in-flight", model: options.model });
      return Promise.resolve();
    }
    const inflight = this.prewarming.get(cwd);
    if (inflight) return inflight.task;

    const abort = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    if (signal.aborted) return Promise.resolve();
    debugLog("prewarm.start", { cwd, model: options.model, thinking: options.thinking });
    const task = this.prewarmNow(options, signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.prewarming.get(cwd)?.task === task) this.prewarming.delete(cwd);
      });
    this.prewarming.set(cwd, { abort, task });
    return task;
  }

  private async prewarmNow(options: VibeProviderTurnOptions, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    assertDirectory(options.cwd);
    // A worker closing in the background is still putting the persisted model
    // back; reading it now would snapshot the value it is replacing.
    await this.awaitTeardowns(options.cwd);
    if (signal.aborted) return;
    // Nothing is using it and it was launched differently: it can never serve
    // this workspace's turns, so replace it instead of warming beside it.
    const stale = this.sessions.get(options.cwd);
    if (stale) await this.dropSession(options.cwd, stale);
    if (signal.aborted) return;

    const startedAt = Date.now();
    const session = await this.createSession({ ...options, signal }, describeBridge(options.capabilities));
    debugLog("prewarm.ready", { cwd: options.cwd, ms: Date.now() - startedAt });
    // A reset, or a turn that opened its own agent while this one was starting,
    // means this session is surplus. Dispose it rather than leak a process.
    if (signal.aborted || this.sessions.has(options.cwd)) {
      debugLog("prewarm.discarded", {
        cwd: options.cwd,
        cancelled: signal.aborted,
        sessionTaken: this.sessions.has(options.cwd),
      });
      await disposeSession(session);
      return;
    }
    this.sessions.set(options.cwd, session);
    this.armIdleReap(options.cwd, session);
  }

  async runTurn(options: VibeProviderTurnOptions): Promise<VibeProviderTurnResult> {
    const { cwd, signal } = options;
    if (signal?.aborted) throw new AcpAbortError("prompt");

    let stopListening: (() => void) | undefined;
    const cancelledWhileQueued = signal && new Promise<never>((_, reject) => {
      const onAbort = () => reject(new AcpAbortError("prompt"));
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    });

    // Only one turn can own the ACP session. Keep the internal chain intact
    // even if a queued caller cancels and stops waiting for its slot.
    const previous = this.queues.get(cwd) ?? Promise.resolve();
    const turn = previous
      // Adopt an agent that was opened ahead of this turn instead of paying the
      // handshake a second time.
      .then(() => this.prewarming.get(cwd)?.task)
      .then(() => {
        stopListening?.();
        return this.runTurnNow(options);
      });
    const settled = turn.catch(() => undefined);
    this.queues.set(cwd, settled);
    void settled.then(() => {
      if (this.queues.get(cwd) === settled) this.queues.delete(cwd);
    });
    return cancelledWhileQueued ? Promise.race([turn, cancelledWhileQueued]) : turn;
  }

  private async runTurnNow(options: VibeProviderTurnOptions): Promise<VibeProviderTurnResult> {
    assertDirectory(options.cwd);
    if (options.signal?.aborted) throw new AcpAbortError("prompt");
    // Same reason as prewarm: a replacement worker must read the settings the
    // previous one has finished restoring, not the ones it is mid-way through.
    await this.awaitTeardowns(options.cwd);
    if (options.signal?.aborted) throw new AcpAbortError("prompt");

    const systemPrompt = options.systemPrompt?.trim() ?? "";
    const bridgeKey = describeBridge(options.capabilities);
    const launchKey = describeLaunch(options);

    let session: WarmSession | undefined;
    let promptText: string | undefined;
    let reusedSession = false;
    let deliveries: Array<{ call: ParkedCall; result: ToolResultMessage }> = [];
    // Named once per turn and recorded in `finally`, so every exit path — reuse,
    // rebuild, park, cancel, timeout — explains itself the same way.
    let selection: { reason: SessionDecisionReason; detail: string } | undefined;
    let dropNote: SessionDropReason | undefined;

    // Mid-turn resume: Pi ran the action Vibe is waiting on, so answer the parked
    // request and pick the same Vibe turn back up instead of starting a new one.
    const waiting = this.sessions.get(options.cwd);
    if (waiting?.pending) {
      deliveries = matchDeliveries(options.messages, waiting.parks);
      // A resumed turn still runs under the capabilities negotiated at
      // `initialize`. If Pi's toolset changed since the park, the agent could
      // hand back an action this turn can no longer execute, so rebuild instead.
      // The launch profile is not part of this check: answering a request the
      // running agent already made spawns nothing, so how it was launched is
      // irrelevant until the next prompt. The reuse path below does check it.
      if (deliveries.length > 0 && waiting.bridgeKey === bridgeKey) {
        session = waiting;
        reusedSession = true;
        // The same request is still in flight; there is nothing new to prompt.
        promptText = undefined;
        selection = {
          reason: "resumed",
          detail: "Pi's tool results resumed the turn that was parked on them",
        };
      } else {
        selection = deliveries.length > 0
          ? {
              reason: "capabilities-changed",
              detail: "the parked turn was cancelled because Pi's client tools changed",
            }
          : {
              reason: "abandoned-prompt",
              detail: "the parked turn was cancelled: Pi moved on without reporting its action's result",
            };
        // Pi's transcript moved on without delivering (abort, retry, or a new
        // user turn). Cancel the suspended turn: leaving it running would wedge
        // the workspace behind a prompt nobody is left to answer.
        await this.abandonPending(options.cwd, waiting);
      }
    }

    if (!session) {
      const current = this.sessions.get(options.cwd);
      // A different tool set means a different delegation contract, which can
      // only be negotiated at `initialize`; a different launch means a different
      // program, which no amount of negotiation can turn into this one.
      const compatible =
        current !== undefined && current.bridgeKey === bridgeKey && current.launchKey === launchKey;
      // Opened ahead of the first turn and never prompted: there is no
      // conversation to reconcile, so adopt the running agent and send a cold
      // prompt. Disposing it here would throw away the handshake we prewarmed.
      const idle = compatible && current.pending === undefined && current.sync === undefined;
      const canReuse = compatible && canContinueSession(current, systemPrompt, options.messages);

      if (idle && current) {
        debugLog("session.adopt", { cwd: options.cwd, sessionId: current.sessionId });
        session = current;
        promptText = renderColdPrompt(systemPrompt, options.messages);
        selection ??= {
          reason: "adopted",
          detail: "adopted the prewarmed agent before its first prompt",
        };
      } else if (canReuse && current?.sync) {
        debugLog("session.reuse", { cwd: options.cwd, sessionId: current.sessionId });
        session = current;
        reusedSession = true;
        const deltaMessages = options.messages.slice(current.sync.syncedInputCount + 1);
        promptText = renderDeltaPrompt(deltaMessages);
        selection ??= {
          reason: "reused",
          detail: "the transcript continued the warm session, so only the delta was sent",
        };
      } else {
        // Diagnostics only: this names the rebuild the branch above decided on,
        // and never decides anything itself.
        selection ??= describeRebuild({
          current,
          bridgeChanged: current !== undefined && current.bridgeKey !== bridgeKey,
          launchChanged: current !== undefined && current.launchKey !== launchKey,
          divergence: current
            ? describeDivergence(current, systemPrompt, options.messages)
            : undefined,
          priorDecision: this.decisions.get(options.cwd),
        });
        if (current) {
          debugLog("session.replaced", {
            cwd: options.cwd,
            sessionId: current.sessionId,
            bridgeChanged: current.bridgeKey !== bridgeKey,
            launchChanged: current.launchKey !== launchKey,
          });
          await this.dropSession(options.cwd, current);
        }
        try {
          session = await this.createSession(options, bridgeKey);
        } catch (error) {
          if (!options.signal?.aborted) {
            this.recordDecision(options.cwd, {
              reason: "open-failed",
              detail: "could not open a new ACP session",
              reused: false,
            });
          }
          throw error;
        }
        this.sessions.set(options.cwd, session);
        this.armIdleReap(options.cwd, session);
        promptText = renderColdPrompt(systemPrompt, options.messages);
      }
    }

    const previousUsage = session.cumulativeUsage;
    let latestUsage = previousUsage;
    let usageDelta: AcpUsage | undefined;
    let contextTokens: number | undefined;
    let text = "";
    let thinking = "";
    /**
     * A `session/prompt` was written for this turn, or an earlier one is still
     * in flight for this session.
     *
     * Delivery is unknown rather than acknowledged: a prompt that reached the
     * agent can make it write files or run commands before it reports anything,
     * so no update does not mean no effect, and a failure past this point must
     * not be replayed.
     */
    let dispatched = false;
    const toolTitles = new Map<string, string>();
    // Client-tool requests are separate from Vibe's own tool-permission flow.
    // Keep the configured policy for Vibe-native actions even when this session
    // advertises Pi tools: an agent may ignore those capabilities and execute its
    // own tools instead (as vibe-acp 3.1.5 does).

    session.active = {
      onUpdate: (update) => {
        const kind = update.sessionUpdate;
        if (kind === "usage_update") {
          // Occupancy is a gauge, not a counter: it can shrink after compaction.
          // Vibe reports zero when it has no measurement.
          if (typeof update.used === "number" && Number.isSafeInteger(update.used) && update.used > 0) {
            contextTokens = update.used;
          }
          const meta = readUsageMeta(update);
          if (meta) {
            latestUsage = mergeUsage(latestUsage, {
              inputTokens: meta.promptTokens,
              outputTokens: meta.completionTokens,
              totalTokens: meta.totalTokens,
              cachedReadTokens: meta.cachedTokens,
            });
          }
          return;
        }
        session.lastUpdateAt = Date.now();
        session.lastStage = kind;
        if (kind === "agent_message_chunk") {
          const chunk = stripAnsi(update.content?.text ?? "");
          if (!chunk) return;
          text += chunk;
          options.onTextDelta?.(chunk);
          return;
        }
        if (kind === "agent_thought_chunk") {
          const chunk = stripAnsi(update.content?.text ?? "");
          if (!chunk) return;
          thinking += chunk;
          options.onThinkingDelta?.(chunk);
          return;
        }
        if (kind === "tool_call" || kind === "tool_call_update") {
          const title = stripAnsi(update.title ?? "").trim();
          if (title && update.toolCallId) toolTitles.set(update.toolCallId, title);
          if (title) options.onToolActivity?.(title);
          return;
        }
      },
      onPermission: async (request) => {
        if (!request?.sessionId || request.sessionId !== session.sessionId || options.signal?.aborted) {
          return { outcome: "cancelled" };
        }
        const confirm = options.permission === "approve" ? undefined : options.confirm;
        // A dialog waits on a person, not on the agent. Judging that wait by the
        // prompt's activity clock would time out a turn whose approval is still
        // on screen; the prompt's hard ceiling still bounds it.
        const resume = confirm
          ? session.client.pausePromptInactivity(session.sessionId)
          : undefined;
        try {
          return await decidePermission(
            request,
            options.permission,
            confirm,
            (id) => toolTitles.get(id),
            options.signal,
          );
        } finally {
          resume?.();
        }
      },
    };

    // How long this turn's parked waits may last; a park can arrive from the
    // moment the prompt is sent, so record it before anything is awaited.
    session.parkedCallMs = options.parkedCallMs;

    try {
      if (promptText !== undefined) {
        const wanted: { mode?: string; model?: string; thinking?: string } = {};
        if (options.mode && options.mode !== session.applied.mode) wanted.mode = options.mode;
        if (options.model && options.model !== session.applied.model) wanted.model = options.model;
        if (options.thinking && options.thinking !== session.applied.thinking) {
          wanted.thinking = options.thinking;
        }

        if (wanted.mode || wanted.model || wanted.thinking) {
          const { applied } = await applyConfig(
            session.client,
            {
              sessionId: session.sessionId,
              configOptions: session.configOptions,
              modes: session.modes.length ? { availableModes: session.modes } : undefined,
            },
            wanted,
            { signal: options.signal },
          );
          session.applied = { ...session.applied, ...applied };
        }
      }

      // Answer Vibe's parked requests from what Pi actually did before resuming,
      // so it continues past them instead of repeating the action.
      for (const { call, result } of deliveries) {
        session.parks.delete(call.id);
        settleClientResult({ call, result, terminals: session.terminals });
      }
      // Every action Pi owed has been answered, so the agent is working again and
      // its own inactivity deadline — not the parked deadline — applies.
      if (session.parks.size === 0 && session.parkQueue.length === 0) {
        this.releaseParkedCalls(session);
      }

      if (promptText !== undefined) {
        this.startPrompt(session, promptText, options);
      }
      // Whatever path got here, a prompt is now pending: on a resume it was
      // dispatched by the turn before this one.
      dispatched = session.pending !== undefined;
      // Silence is measured from the moment this turn starts waiting. Without
      // this reset, the first check of any turn that follows a pause reports the
      // pause as agent silence — `vibe · silent 3m` half a second into a turn the
      // agent has not even started thinking about.
      session.lastUpdateAt = Date.now();
      session.lastStage = undefined;
      const boundary = await this.withIdleReport(session, options, () =>
        this.awaitBoundary(session, options),
      );
      if (boundary.kind === "done") {
        // The request is finished, so the next turn is a new prompt rather than
        // a resume of this one.
        session.pending = undefined;
      }

      const boundaryUsage = boundary.kind === "done" ? boundary.usage : undefined;
      // A prompt result covers this turn while the counters seen during it are
      // session-cumulative; treating one as the other reports zero tokens spent.
      const reconciled = reconcileTurnUsage(previousUsage, latestUsage, boundaryUsage);
      latestUsage = reconciled.cumulative;
      usageDelta = reconciled.perTurn;
      session.cumulativeUsage = latestUsage;

      if (boundary.kind === "parked") {
        // This Pi turn ends here. The next one delivers the results and resumes
        // the same Vibe turn, so nothing is marked synced yet.
        return {
          sessionId: session.sessionId,
          stopReason: "tool_use",
          cancelled: false,
          reusedSession,
          text,
          thinking,
          parks: boundary.parks,
          usageDelta,
          contextTokens,
          cumulativeUsage: latestUsage,
          applied: { ...session.applied },
          commitSync: () => undefined,
        };
      }

      const cancelled = boundary.cancelled;
      if (cancelled) {
        // An aborted turn leaves Vibe's internal conversation state uncertain;
        // drop the warm session so the next turn starts cleanly.
        await this.dropSession(options.cwd, session);
        dropNote = "cancelled";
      }

      const inputCount = options.messages.length;
      const inputFingerprint = fingerprintMessages(options.messages);

      return {
        sessionId: session.sessionId,
        stopReason: boundary.stopReason,
        cancelled,
        reusedSession,
        text,
        thinking,
        usageDelta,
        contextTokens,
        cumulativeUsage: latestUsage,
        applied: { ...session.applied },
        commitSync: (assistantMessage) => {
          if (cancelled || this.sessions.get(options.cwd) !== session) return;
          session.sync = {
            systemPrompt,
            syncedInputCount: inputCount,
            syncedInputFingerprint: inputFingerprint,
            syncedAssistantFingerprint: fingerprintMessages([assistantMessage]),
          };
        },
      };
    } catch (error) {
      if (session.parkedExpiry) await this.awaitTeardowns(options.cwd);
      else await this.dropSession(options.cwd, session);
      // A turn that failed or timed out took its session with it; naming which
      // one is what explains the rebuild the next turn has to pay for. The error
      // text itself is not kept: `/vibe` reports fixed reasons only.
      dropNote = error instanceof AcpTimeoutError
        ? "timeout"
        : error instanceof AcpAbortError
          ? "cancelled"
          : "error";
      throw explainTurnError(error, session.authMethodCount, {
        stage: session.lastStage,
        silentMs: Date.now() - session.lastUpdateAt,
        dispatched,
      });
    } finally {
      session.active = undefined;
      // A resident worker always has a reaper; a session that is still parked
      // keeps one that finds work in flight and re-arms itself, and a session
      // dropped by the catch no longer belongs to the pool.
      if (this.sessions.get(options.cwd) === session) this.armIdleReap(options.cwd, session);
      // A parked expiry already recorded the close, including when it raced
      // this turn's batch collection.
      if (!session.parkedExpiry) {
        // Every selection path names its reason; the fallback only covers a path
        // that returned without selecting a session, which none does.
        const decided = selection ?? {
          reason: "cold-start" as const,
          detail: "no warm session for this workspace",
        };
        this.recordDecision(options.cwd, {
          reason: decided.reason,
          detail: decided.detail,
          reused: reusedSession,
          sessionId: session.sessionId,
          dropped: dropNote,
        });
      }
    }
  }

  /** Keep one line per turn on how the warm session was kept or rebuilt. */
  private recordDecision(cwd: string, decision: Omit<SessionDecision, "at">): void {
    const full: SessionDecision = { ...decision, at: Date.now() };
    this.decisions.set(cwd, full);
    debugLog("session.decision", {
      cwd,
      reason: full.reason,
      reused: full.reused,
      sessionId: full.sessionId,
      dropped: full.dropped,
    });
  }

  /**
   * Send the prompt for the turn in flight and remember it.
   *
   * The request is stored rather than awaited: a park ends the Pi turn while
   * Vibe is still working, and the answer is only written on a later turn. The
   * promise is flattened to a value so a rejection nobody is listening to yet
   * cannot surface as an unhandled rejection.
   */
  private startPrompt(
    session: WarmSession,
    promptText: string,
    options: VibeProviderTurnOptions,
  ): void {
    const abort = new AbortController();
    const bridging = session.bridgeKey !== "";
    // The inactivity deadline applies to every prompt: an agent that goes quiet
    // is stuck whether or not it can delegate. A bridged turn is not unbounded —
    // the parked wait has its own deadline, and this ceiling still caps the whole
    // prompt whatever it is doing.
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    const maxTimeoutMs = bridging ? BRIDGED_PROMPT_MAX_MS : undefined;
    session.pending = {
      abort,
      settled: session.client
        .prompt(session.sessionId, promptText, { signal: abort.signal, timeoutMs, maxTimeoutMs })
        .then(
          (result) => ({ ok: true as const, result }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    };
  }

  /**
   * Run `wait` while reporting silence.
   *
   * The turn deadline is fifteen minutes, so an agent that stops talking leaves
   * the user staring at nothing for a quarter of an hour. Reporting the silence
   * is what lets someone tell "still thinking" from "never coming back".
   */
  private async withIdleReport<T>(
    session: WarmSession,
    options: VibeProviderTurnOptions,
    wait: () => Promise<T>,
  ): Promise<T> {
    const reportEvery = options.idleReportMs ?? IDLE_REPORT_MS;
    if (!options.onIdle || reportEvery <= 0) return wait();
    let reportedAt = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      const silent = now - session.lastUpdateAt;
      if (silent < reportEvery || now - reportedAt < reportEvery) return;
      reportedAt = now;
      debugLog("idle.report", { silentMs: silent });
      options.onIdle?.(silent);
    }, Math.max(1, Math.min(IDLE_POLL_MS, reportEvery)));
    timer.unref();
    try {
      return await wait();
    } finally {
      clearInterval(timer);
    }
  }

  /** Wait for this turn to either finish or hand an action to Pi. */
  private async awaitBoundary(
    session: WarmSession,
    options: VibeProviderTurnOptions,
  ): Promise<TurnBoundary> {
    const pending = session.pending;
    if (!pending) throw new Error("no prompt is in flight");

    // Requests that arrived while Pi was busy with the previous actions.
    if (session.parkQueue.length > 0) {
      return { kind: "parked", parks: this.drainParks(session) };
    }

    let waiter: (() => void) | undefined;
    // Forward this turn's abort to Vibe while it is the turn we are waiting on.
    // It is detached afterwards: ending at a park abandons this signal, and the
    // agent's work must not be cancelled by it.
    const onAbort = () => pending.abort.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const raced = await Promise.race([
        pending.settled.then((settled) => ({ kind: "settled" as const, settled })),
        new Promise<{ kind: "parked" }>((resolve) => {
          waiter = () => resolve({ kind: "parked" });
          session.parkWaiters.push(waiter);
        }),
      ]);

      if (raced.kind === "parked") {
        // Sibling calls from one model step arrive back to back; collect them
        // into a single set of Pi tool calls instead of several rounds.
        await delay(PARK_COLLECT_MS);
        if (session.parkedExpiry) throw session.parkedExpiry;
        return { kind: "parked", parks: this.drainParks(session) };
      }

      if (session.parkedExpiry) throw session.parkedExpiry;
      const { settled } = raced;
      if (!settled.ok) {
        if (settled.error instanceof AcpAbortError) {
          return { kind: "done", stopReason: "cancelled", cancelled: true };
        }
        throw settled.error;
      }
      const stopReason = settled.result.stopReason ?? "end_turn";
      return {
        kind: "done",
        stopReason,
        cancelled: stopReason === "cancelled",
        usage: settled.result.usage ?? undefined,
      };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (waiter) {
        const index = session.parkWaiters.indexOf(waiter);
        if (index !== -1) session.parkWaiters.splice(index, 1);
      }
    }
  }

  /** Move queued client-tool requests into the set Pi is about to run. */
  private drainParks(session: WarmSession): ParkedCall[] {
    const parks = session.parkQueue.splice(0, session.parkQueue.length);
    for (const park of parks) session.parks.set(park.id, park);
    return parks;
  }

  /**
   * Start the parked-session deadline and stop judging the wait as agent silence.
   *
   * Vibe asked Pi to act and is blocked on the answer, which may sit behind a
   * human approval or a slow command. The prompt's inactivity clock reads that as
   * a hung agent and kills a turn that is behaving exactly as designed, so it is
   * paused here and replaced by this deadline — which is the wait that lights
   * this clock, not the agent's work. The prompt's hard ceiling stays armed.
   */
  private holdForParkedCalls(session: WarmSession): void {
    if (session.parkedTimer) return;
    const limit = session.parkedCallMs ?? PARKED_CALL_TIMEOUT_MS;
    session.resumePromptInactivity ??= session.client.pausePromptInactivity(session.sessionId);
    if (limit <= 0) return;
    session.parkedTimer = setTimeout(() => {
      session.parkedTimer = undefined;
      void this.expireParkedCalls(session, limit);
    }, limit);
    session.parkedTimer.unref?.();
    debugLog("park.hold", { sessionId: session.sessionId, ms: limit });
  }

  /** Resume the prompt's own clock once Pi has answered every parked call. */
  private releaseParkedCalls(session: WarmSession): void {
    if (session.parkedTimer) {
      clearTimeout(session.parkedTimer);
      session.parkedTimer = undefined;
    }
    const resume = session.resumePromptInactivity;
    session.resumePromptInactivity = undefined;
    if (!resume) return;
    debugLog("park.release", { sessionId: session.sessionId });
    resume();
  }

  /**
   * The parked deadline expired: Pi never reported on the actions it owns.
   *
   * Failing the requests answers the waiting agent instead of leaving it blocked,
   * and the worker is dropped because the suspended turn can no longer be
   * resumed: its results are gone, so every later turn rebuilds from the
   * transcript anyway. Holding the agent would only pin a process nobody can use.
   */
  private async expireParkedCalls(session: WarmSession, limitMs: number): Promise<void> {
    if (this.sessions.get(session.cwd) !== session) return;
    const message = `Pi did not report a result for this action within ${formatLimit(limitMs)}`;
    session.parkedExpiry = new Error(message);
    const orphaned = takeParks(session);
    for (const park of orphaned) park.deferred.fail(message);
    debugLog("park.expired", {
      cwd: session.cwd,
      sessionId: session.sessionId,
      parks: orphaned.length,
      ms: limitMs,
    });
    this.recordDecision(session.cwd, {
      reason: "parked-expiry",
      detail: PARKED_EXPIRY_DETAIL,
      reused: false,
    });
    await this.dropSession(session.cwd, session);
  }

  /**
   * Cancel a turn whose tool results never arrived, then drop the session.
   *
   * The rebuild below would dispose this session anyway: a parked turn never
   * commits its sync state, so it can never be reused. Cancelling first is what
   * guarantees the abandoned agent stops working before its replacement starts,
   * and that the requests it is waiting on are answered rather than dropped with
   * the process.
   */
  private async abandonPending(cwd: string, session: WarmSession): Promise<void> {
    const pending = session.pending;
    session.pending = undefined;
    pending?.abort.abort();
    for (const park of takeParks(session)) {
      park.deferred.fail("Pi did not report a result for this action");
    }
    await this.dropSession(cwd, session);
  }


  private async createSession(
    options: VibeProviderTurnOptions,
    bridgeKey: string,
  ): Promise<WarmSession> {
    let sessionRef: WarmSession | undefined;
    let authMethodCount = 0;
    const terminals = new TerminalRegistry();
    const launchKey = describeLaunch(options);
    const clientName = effectiveClientName(options);

    const client = new AcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      abortGraceMs: options.abortGraceMs,
      capabilities: options.capabilities,
      onSessionUpdate: (sessionId, update) => {
        if (sessionRef && sessionId === sessionRef.sessionId) {
          sessionRef.active?.onUpdate(update);
        }
      },
      onPermissionRequest: async (request) => {
        if (!sessionRef?.active) return { outcome: "cancelled" };
        return sessionRef.active.onPermission(request);
      },
      onClientTool: ({ method, params, deferred }) => {
        const session = sessionRef;
        const payload = (params ?? {}) as Record<string, unknown>;
        // Only serve the session we negotiated, and only the tools we advertised:
        // anything else would let the agent borrow authority Pi never granted.
        if (!session || payload.sessionId !== session.sessionId) {
          deferred.fail(`${method} does not belong to this session`);
          return "deferred";
        }
        if (!isClientMethodAdvertised(method, session.bridgeKey)) {
          deferred.fail(`${method} was not advertised by this client`);
          return "deferred";
        }

        const decision = planClientRequest({
          method,
          params: payload,
          deferred,
          terminals: session.terminals,
        });
        if (decision.kind === "immediate") {
          if (decision.error) {
            deferred.fail(decision.error);
          } else if (decision.result === undefined) {
            deferred.fail(`${method} is not supported by this client`);
          } else {
            deferred.settle(decision.result);
          }
          return "deferred";
        }

        // Park it: the turning point of this whole design. Vibe waits, this Pi
        // turn ends with a real tool call, and the result arrives on a later one.
        session.parkQueue.push(decision.call);
        // The wait starts now, not when the batch is handed to Pi: from this
        // moment the agent is blocked on us, so its silence is not its own.
        this.holdForParkedCalls(session);
        for (const wake of session.parkWaiters.splice(0)) wake();
        return "deferred";
      },
    });

    try {
      const init = await client.initialize(
        {
          name: clientName,
          title: "Pi",
          version: effectiveClientVersion(options),
        },
        { signal: options.signal },
      );
      authMethodCount = init.authMethods?.length ?? 0;
      const closeSupported = supportsSessionClose(init);

      const created = await client.newSession(options.cwd, { signal: options.signal });
      const configOptions = created.configOptions ?? [];
      const applied: WarmSession["applied"] = {};
      for (const id of ["mode", "model", "thinking"] as const) {
        const current = configOptions.find((option) => option.id === id)?.currentValue;
        if (typeof current === "string") applied[id] = current;
      }

      sessionRef = {
        client,
        sessionId: created.sessionId,
        cwd: options.cwd,
        closeSupported,
        authMethodCount,
        configOptions,
        modes: created.modes?.availableModes ?? [],
        initial: { model: applied.model, thinking: applied.thinking },
        applied,
        bridgeKey,
        launchKey,
        terminals,
        parks: new Map(),
        parkQueue: [],
        parkWaiters: [],
        lastUpdateAt: Date.now(),
      };
      return sessionRef;
    } catch (error) {
      await client.dispose().catch(() => undefined);
      if (error instanceof AcpAbortError) throw error;
      throw explainTurnError(error, authMethodCount);
    }
  }

  private async dropSession(cwd: string, session: WarmSession): Promise<void> {
    if (this.sessions.get(cwd) === session) {
      this.sessions.delete(cwd);
    }
    await this.teardown(cwd, session);
  }
}

async function disposeSession(session: WarmSession): Promise<void> {
  // Teardown owns every clock: a reaper that fires here would race the disposal
  // it was meant to trigger, and the parked deadline has nothing left to fail.
  clearIdleReap(session);
  clearParkedDeadline(session);
  // Stop a turn still in flight first: closing under it would leave the agent
  // reporting a cancel it never acknowledged.
  session.pending?.abort.abort();
  session.pending = undefined;
  session.terminals.clear();
  await restorePersistedSettings(session);
  if (session.closeSupported) {
    await session.client.closeSession(session.sessionId).catch(() => undefined);
  }
  await session.client.dispose().catch(() => undefined);
}

function clearIdleReap(session: WarmSession): void {
  if (!session.idleReap) return;
  clearTimeout(session.idleReap);
  session.idleReap = undefined;
}

function clearParkedDeadline(session: WarmSession): void {
  if (session.parkedTimer) {
    clearTimeout(session.parkedTimer);
    session.parkedTimer = undefined;
  }
  session.resumePromptInactivity = undefined;
}

/** Remove every action still waiting on Pi, so the caller can answer them. */
function takeParks(session: WarmSession): ParkedCall[] {
  const parks = [...session.parks.values(), ...session.parkQueue];
  session.parks.clear();
  session.parkQueue.length = 0;
  return parks;
}

/** `120ms`, `45s`, `30m` — for a deadline the user has to reason about. */
function formatLimit(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

/**
 * Put back the model and thinking level Vibe had persisted before this session.
 *
 * ACP exposes no session-scoped model option: `session/set_config_option` on
 * `model` or `thinking` writes the user's `~/.vibe/config.toml`, which would
 * otherwise leave Pi's `/model` pick changing the default of the `vibe` CLI.
 * Only values this session changed are restored, and failures are swallowed so
 * teardown never fails because the agent refused a write.
 */
async function restorePersistedSettings(session: WarmSession): Promise<void> {
  const initial = session.initial;
  if (!initial) return;
  for (const id of ["model", "thinking"] as const) {
    const original = initial[id];
    if (!original || original === session.applied[id]) continue;
    await session.client
      .setConfigOption(session.sessionId, id, original, { timeoutMs: 5_000 })
      .catch(() => undefined);
  }
}

/**
 * Fingerprint the delegation contract. Two turns with different client tools
 * need different sessions: capabilities are only negotiated at `initialize`.
 */
export function isClientMethodAdvertised(method: string, bridgeKey: string): boolean {
  const advertised = new Set(bridgeKey.split(","));
  if (method === CLIENT_METHODS.fsWriteTextFile) return advertised.has("write");
  if (
    method === CLIENT_METHODS.terminalCreate ||
    method === CLIENT_METHODS.terminalOutput ||
    method === CLIENT_METHODS.terminalWaitForExit ||
    method === CLIENT_METHODS.terminalKill ||
    method === CLIENT_METHODS.terminalRelease
  ) {
    return advertised.has("terminal");
  }
  return false;
}

export function describeBridge(capabilities: AcpClientCapabilities | undefined): string {
  if (!capabilities) return "";
  const parts: string[] = [];
  if (capabilities.fs?.writeTextFile) parts.push("write");
  if (capabilities.terminal) parts.push("terminal");
  return parts.join(",");
}

/**
 * The environment the agent actually runs under.
 *
 * `AcpClient` spawns with `options.env ?? process.env`, so an omitted environment
 * means the bridge's own, not an empty one. Reading the option directly would
 * make those two spellings look like different launches.
 */
function effectiveEnv(options: Pick<VibeProviderTurnOptions, "env">): NodeJS.ProcessEnv {
  return options.env ?? process.env;
}

/**
 * The client name announced at `initialize`, resolved the same way the agent's
 * environment is. It is negotiated once, so a different name is a different
 * client to the agent and cannot be re-announced on a running session.
 */
function effectiveClientName(
  options: Pick<VibeProviderTurnOptions, "clientName" | "env">,
): string {
  return options.clientName ?? readLaunchEnv(effectiveEnv(options), "PI_VIBE_ACP_CLIENT_NAME") ?? "pi";
}

function effectiveClientVersion(options: Pick<VibeProviderTurnOptions, "clientVersion">): string {
  return options.clientVersion ?? "unknown";
}

function readLaunchEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return env[name];
  // Match spawn: Windows keys are case insensitive, but plain JS objects are
  // not. When both casing variants are present, spawn keeps the first sorted key.
  let first: string | undefined;
  for (const key in env) {
    if (key.toUpperCase() === name && (first === undefined || key < first)) first = key;
  }
  return first === undefined ? undefined : env[first];
}

/**
 * Fingerprint how the agent would be launched: the program, its arguments, the
 * environment that decides which program and configuration resolve, and the
 * client identity negotiated at `initialize`.
 *
 * Two turns with the same transcript and tools but a different binary are still
 * two different agents, and a warm session started the wrong way cannot be
 * corrected after the fact — its `initialize` and `session/new` already ran
 * against the old launch.
 */
export function describeLaunch(
  options: Pick<VibeProviderTurnOptions, "command" | "args" | "env" | "clientName" | "clientVersion">,
): string {
  const env = effectiveEnv(options);
  const profile = [
    resolveCommand(options.command),
    options.args ?? [],
    LAUNCH_ENV_NAMES.map((name) => readLaunchEnv(env, name) ?? null),
    effectiveClientName(options),
    effectiveClientVersion(options),
  ];
  return createHash("sha256").update(JSON.stringify(profile)).digest("hex");
}

/**
 * Pair parked calls with the Pi tool results that answer them.
 *
 * Matched by shadow `toolCallId`, which is what Pi's transcript carries and the
 * only thing tying a later turn back to the request Vibe is still waiting on.
 */
export function matchDeliveries(
  messages: readonly Message[],
  parks: ReadonlyMap<string, ParkedCall>,
): Array<{ call: ParkedCall; result: ToolResultMessage }> {
  if (parks.size === 0) return [];
  const deliveries: Array<{ call: ParkedCall; result: ToolResultMessage }> = [];
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const call = parks.get(message.toolCallId);
    if (call) deliveries.push({ call, result: message });
  }
  return deliveries;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Whether the warm session can continue this transcript.
 *
 * This is the reuse predicate, and the only one: `describeDivergence` below
 * explains the reason a `false` produced, it never decides anything.
 */
function canContinueSession(
  session: WarmSession,
  systemPrompt: string,
  messages: readonly Message[],
): boolean {
  return describeDivergence(session, systemPrompt, messages) === undefined;
}

/**
 * Why the warm transcript cannot continue with these messages, or `undefined`
 * when it can.
 *
 * Each divergence gets its own wording: "rebuilt" alone does not tell anyone
 * whether the conversation was edited, retried, or merely expected to continue
 * a reply the agent never produced.
 */
function describeDivergence(
  session: WarmSession,
  systemPrompt: string,
  messages: readonly Message[],
): string | undefined {
  const sync = session.sync;
  if (!sync) return "the session has no completed turn to continue";
  if (sync.systemPrompt !== systemPrompt) return "the system prompt changed";
  // Next turn must contain: previous inputs + previous assistant reply + >=1 new message.
  if (messages.length <= sync.syncedInputCount + 1) return "no new message to send";

  const previousAssistant = messages[sync.syncedInputCount];
  if (!previousAssistant || previousAssistant.role !== "assistant") {
    return "the reply the agent produced is no longer in the transcript";
  }

  const prefixFingerprint = fingerprintMessages(messages.slice(0, sync.syncedInputCount));
  if (prefixFingerprint !== sync.syncedInputFingerprint) return "an earlier message changed";

  const assistantFingerprint = fingerprintMessages([previousAssistant]);
  if (assistantFingerprint !== sync.syncedAssistantFingerprint) {
    return "the last reply changed (edited or retried)";
  }
  return undefined;
}

/**
 * Name the reason a turn rebuilt its session instead of reusing one.
 *
 * This only reports the outcome of the selection above; it must never be used to
 * decide one. Inputs are fingerprints and flags, and its output is fixed text, so
 * nothing derived from the conversation or the environment can reach `/vibe`.
 */
function describeRebuild(input: {
  current: WarmSession | undefined;
  bridgeChanged: boolean;
  launchChanged: boolean;
  /** Filled in when the warm transcript cannot continue the conversation. */
  divergence: string | undefined;
  priorDecision?: SessionDecision;
}): { reason: SessionDecisionReason; detail: string } {
  const { current } = input;
  if (input.bridgeChanged) {
    return {
      reason: "capabilities-changed",
      detail: "Pi's client tools changed, which is only negotiated at startup",
    };
  }
  if (input.launchChanged) {
    return { reason: "launch-config-changed", detail: "the agent launch profile changed" };
  }
  if (current) {
    return {
      reason: "transcript-divergence",
      detail: input.divergence ?? "the warm session could not be continued",
    };
  }
  const prior = input.priorDecision;
  // Only an expiry event, not a later turn that rebuilt because of it.
  if (prior?.reason === "idle-expiry" && prior.sessionId === undefined) {
    return { reason: "idle-expiry", detail: "the previous worker reached its idle limit" };
  }
  if (prior?.reason === "parked-expiry" && prior.sessionId === undefined) {
    return { reason: "parked-expiry", detail: PARKED_EXPIRY_DETAIL };
  }
  const priorDrop = prior?.dropped;
  return {
    reason: "cold-start",
    detail: priorDrop
      ? `no warm session: the previous one closed after ${DROP_LABELS[priorDrop]}`
      : "no warm session for this workspace",
  };
}

const PARKED_EXPIRY_DETAIL = "the previous worker closed while waiting for Pi to report a parked action";

const DROP_LABELS: Record<SessionDropReason, string> = {
  cancelled: "the turn was cancelled",
  timeout: "its prompt timed out",
  error: "a turn failed",
};

const DECISION_LABELS: Record<SessionDecisionReason, string> = {
  resumed: "resumed",
  reused: "reused",
  adopted: "adopted",
  "cold-start": "rebuilt",
  "transcript-divergence": "rebuilt",
  "capabilities-changed": "rebuilt",
  "launch-config-changed": "rebuilt",
  "idle-expiry": "rebuilt",
  "parked-expiry": "rebuilt",
  "open-failed": "open failed",
  "abandoned-prompt": "rebuilt",
};

/**
 * One line for `/vibe`: why the last turn kept or rebuilt its warm session.
 *
 * Everything it prints comes from the fixed reason vocabulary above — never a
 * prompt, a transcript message, an environment value, an agent error, or a
 * capability fingerprint, because `/vibe` output ends up in bug reports.
 */
export function describeSessionDecision(decision: SessionDecision, now = Date.now()): string {
  const expired = decision.reason === "idle-expiry" || decision.reason === "parked-expiry";
  const label = expired && decision.sessionId === undefined ? "closed" : DECISION_LABELS[decision.reason];
  const parts = [label, decision.detail];
  const age = formatDuration(Math.max(0, now - decision.at));
  if (age) parts.push(`${age} ago`);
  if (decision.dropped) parts.push(`then closed after ${DROP_LABELS[decision.dropped]}`);
  return parts.filter(Boolean).join(" · ");
}

/** Deterministic fingerprint of normalized conversation messages for warm-session reuse. */
export function fingerprintMessages(messages: readonly Message[]): string {
  const hash = createHash("sha256");
  for (const message of messages) {
    hash.update(message.role);
    hash.update("\0");
    hash.update(extractMessageText(message));
    hash.update("\0\n");
  }
  return hash.digest("hex");
}

/** Render a full cold-start prompt from Pi's system prompt and conversation transcript. */
export function renderColdPrompt(
  systemPrompt: string | undefined,
  messages: readonly Message[],
): string {
  const conversation = messages.filter((message) => message.role !== "system");
  const sections: string[] = [];

  const trimmedSystem = systemPrompt?.trim();
  if (trimmedSystem) {
    sections.push(`<system_instructions>\n${trimmedSystem}\n</system_instructions>`);
  }

  if (conversation.length === 1 && conversation[0].role === "user") {
    sections.push(extractMessageText(conversation[0]));
    return sections.join("\n\n");
  }

  if (conversation.length > 0) {
    const historyLines = conversation.map((message) => {
      const label = message.role === "user"
        ? "User"
        : message.role === "assistant"
          ? "Assistant"
          : `Tool (${message.toolName})`;
      return `${label}:\n${extractMessageText(message)}`;
    });
    sections.push(`<conversation>\n${historyLines.join("\n\n")}\n</conversation>`);
  }

  return sections.join("\n\n") || "Continue.";
}

/** Render only the new messages appended since the last synced turn. */
export function renderDeltaPrompt(messages: readonly Message[]): string {
  const conversation = messages.filter((message) => message.role !== "system");
  if (conversation.length === 1 && conversation[0].role === "user") {
    return extractMessageText(conversation[0]) || "Continue.";
  }

  const lines = conversation.map((message) => {
    const label = message.role === "user"
      ? "User"
      : message.role === "assistant"
        ? "Assistant"
        : `Tool (${message.toolName})`;
    return `${label}:\n${extractMessageText(message)}`;
  });
  return lines.join("\n\n") || "Continue.";
}

function extractMessageText(message: Message): string {
  if (message.role === "system") {
    return typeof message.content === "string"
      ? message.content
      : message.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .filter(Boolean)
          .join("\n");
  }
  if (message.role === "user") {
    if (typeof message.content === "string") return message.content;
    return message.content
      .map((block) => (block.type === "text" ? block.text : "[image attached]"))
      .filter(Boolean)
      .join("\n");
  }
  if (message.role === "assistant") {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text" && block.text) parts.push(block.text);
      else if (block.type === "toolCall") {
        parts.push(`[tool call: ${block.name}(${JSON.stringify(block.arguments)})]`);
      }
    }
    return parts.join("\n");
  }
  // toolResult
  return message.content
    .map((block) => (block.type === "text" ? block.text : "[image output]"))
    .filter(Boolean)
    .join("\n");
}
