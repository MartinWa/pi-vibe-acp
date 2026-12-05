import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  createVibeRuntime,
  VIBE_PROVIDER_ID,
  type CreateVibeProviderOptions,
  type VibeProviderRuntimeSettings,
} from "./lib/provider.js";
import { describeSessionDecision, VibeSessionPool } from "./lib/provider-session.js";
import {
  formatDuration,
  formatUsage,
  previewText,
  statusSummary,
  type VibeToolDetails,
} from "./lib/render.js";
import {
  flushVibeTeardowns,
  readVibeDoctor,
  runVibeTask,
  stripAnsi,
  VIBE_PERMISSIONS,
  VibeAcpError,
  type VibePermission,
  type VibeProgress,
  type VibeRunResult,
} from "./lib/vibe.js";

const DEFAULT_TIMEOUT_SECONDS = 900;
const VIBE_MODES = ["ask", "accept-edits", "smart-approve", "auto-approve"] as const;

const vibeParameters = Type.Object({
  prompt: Type.String({
    description:
      "The task to hand to Vibe. Be self-contained: Vibe starts with no view of this conversation, " +
      "so state the goal, the files or directories involved, and what counts as done.",
  }),
  cwd: Type.Optional(
    Type.String({
      description: "Working directory for the Vibe session. Defaults to the current directory.",
    }),
  ),
  mode: Type.Optional(
    Type.String({
      description:
        "Vibe approval policy for the session: ask, accept-edits, smart-approve, or auto-approve. " +
        "Defaults to whatever Vibe has configured.",
    }),
  ),
  model: Type.Optional(
    Type.String({ description: "Vibe model alias (for example mistral-large-4-0 or zai-glm-5-3)." }),
  ),
  thinking: Type.Optional(
    Type.String({ description: "Reasoning level: off, low, medium, high, xhigh, or max." }),
  ),
  permission: Type.Optional(
    StringEnum(VIBE_PERMISSIONS, {
      description:
        "How to answer Vibe's tool-permission requests: approve (default, no dialog), " +
        "ask (one dialog per action pattern, needs a UI), or deny. " +
        "This does not restrict tools Vibe's own policy runs without asking.",
    }),
  ),
  timeoutSeconds: Type.Optional(
    Type.Number({
      description: `Inactivity timeout in seconds (5-3600, default ${DEFAULT_TIMEOUT_SECONDS}); resets on agent activity up to a 2h hard cap.`,
      minimum: 5,
      maximum: 3600,
    }),
  ),
});

type VibeParams = {
  prompt: string;
  cwd?: string;
  mode?: string;
  model?: string;
  thinking?: string;
  permission?: (typeof VIBE_PERMISSIONS)[number];
  timeoutSeconds?: number;
};

export default function (pi: ExtensionAPI) {
  const pool = new VibeSessionPool({ idleReapMs: readIdleReapMs() });
  const providerSettings: VibeProviderRuntimeSettings = {};
  let activeCwd = process.cwd();
  let activeUi: ExtensionUIContext | undefined;
  let activeHasUI = false;

  const providerDeps: CreateVibeProviderOptions = {
    pool,
    getCwd: () => activeCwd,
    getSettings: () => providerSettings,
    ui: {
      hasUI: () => activeHasUI,
      confirm: (title, message, opts) =>
        activeUi ? activeUi.confirm(title, message, opts) : Promise.resolve(false),
      setStatus: (key, text) => activeUi?.setStatus(key, text),
    },
  };

  /**
   * Start the agent as soon as we know a `vibe/*` model is in use.
   *
   * The handshake is seconds of silence with nothing to show for it, and it is
   * the one part of a turn that does not need the conversation. Warming it here
   * moves that cost out of the first prompt. Failures are silent: a warm agent
   * is an optimization.
   */
  const { provider, prewarm: prewarmModel } = createVibeRuntime(providerDeps);
  const prewarm = (model: Parameters<typeof prewarmModel>[0] | undefined): void => {
    if (!model) return;
    // Escape hatch for measuring and for agents that dislike a warm process.
    if (process.env.PI_VIBE_ACP_NO_PREWARM?.trim() === "1") return;
    void prewarmModel(model).catch(() => undefined);
  };

  pi.on("session_start", async (_event, ctx) => {
    activeCwd = ctx.cwd;
    activeUi = ctx.ui;
    activeHasUI = ctx.hasUI;
    await pool.reset();
    prewarm(ctx.model);
  });

  pi.on("model_select", async (event) => {
    if (event.model?.provider !== VIBE_PROVIDER_ID) {
      // Switched away from Vibe: a warm agent is 160-280 MB and nothing is going
      // to prompt it, so close it rather than hold it for the rest of the session.
      await pool.reset();
      return;
    }
    prewarm(event.model);
  });

  pi.on("session_shutdown", async () => {
    activeUi = undefined;
    activeHasUI = false;
    await pool.reset();
    // A finished `vibe` tool call returns before its agent has exited; wait for
    // those rather than leaving processes behind on the way out.
    await flushVibeTeardowns();
  });

  pi.registerProvider(provider);

  pi.registerTool({
    name: "vibe",
    label: "Mistral Vibe",
    description:
      "Delegate a self-contained coding task to Mistral Vibe's own agent over ACP (vibe-acp). " +
      "Vibe runs its own tool loop in the given directory and this returns its final message plus token counts. " +
      "Model usage is Vibe's, not this session's.",
    promptSnippet:
      "Hand a self-contained task to Mistral Vibe's agent (ACP), which runs in its own tool loop",
    promptGuidelines: [
      "Use vibe when the user asks for Mistral Vibe specifically, or when a task should run in Vibe's own agent loop instead of this session's tools.",
      "Give vibe a self-contained prompt: it cannot see this conversation, and it edits the working tree itself.",
      "Permission only governs requests sent to Pi, not actions Vibe approves itself. Approve is the default; use permission \"ask\" when the user wants a dialog per action pattern, and do not assume deny is a read-only sandbox.",
      "Read vibe's token counts from its details, not as this session's usage; those tokens are billed to Vibe.",
    ],
    parameters: vibeParameters,
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const input = params as VibeParams;
      const cwd = resolveCwd(input.cwd, ctx.cwd);
      const permission = input.permission ?? "approve";
      const timeoutSeconds = clampSeconds(input.timeoutSeconds);

      const base: VibeToolDetails = {
        complete: false,
        text: "",
        toolCalls: [],
        applied: {},
        stage: "starting",
      };

      if (permission === "ask" && !ctx.hasUI) {
        throw new Error(
          'vibe: permission "ask" needs an interactive session; use "deny" or "approve" instead.',
        );
      }

      const dialogLifetime = new AbortController();
      const dialogSignal = signal ? AbortSignal.any([signal, dialogLifetime.signal]) : dialogLifetime.signal;
      let result: VibeRunResult;
      try {
        result = await runVibeTask({
          cwd,
          prompt: input.prompt,
          mode: input.mode,
          model: input.model,
          thinking: input.thinking,
          permission,
          timeoutMs: timeoutSeconds * 1_000,
          command: process.env.VIBE_ACP_BIN,
          clientName: process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
          signal,
          onProgress: (progress) => {
            onUpdate?.({
              content: [
                { type: "text", text: progress.text || thinkingTail(progress) || "Vibe is starting…" },
              ],
              details: {
                ...base,
                text: progress.text,
                toolCalls: progress.toolCalls,
                usage: progress.usage,
                thinking: progress.thinking,
                thoughts: progress.thoughts,
                stage: progress.stage,
                silentMs: progress.silentMs,
              },
            });
          },
          confirm:
            permission === "ask" && ctx.hasUI
              ? ({ title, message }) => ctx.ui.confirm(title, message, { signal: dialogSignal })
              : undefined,
        });
      } catch (error) {
        if (error instanceof VibeAcpError) throw new Error(error.message);
        throw error;
      } finally {
        dialogLifetime.abort();
      }

      const details: VibeToolDetails = {
        complete: true,
        text: result.text,
        sessionId: result.sessionId,
        stopReason: result.stopReason,
        cancelled: result.cancelled,
        usage: result.usage,
        toolCalls: result.toolCalls,
        applied: result.applied,
        thoughts: result.thoughts,
        thinking: result.thinking,
        stage: "done",
        durationMs: result.durationMs,
        truncated: result.truncated,
      };

      return {
        content: [{ type: "text", text: modelFacingText(result) }],
        details,
      };
    },

    renderCall(args, theme) {
      const input = args as VibeParams;
      let line = theme.fg("toolTitle", theme.bold("vibe "));
      line += theme.fg("dim", previewText(input.prompt ?? "", 64));
      if (input.cwd) line += theme.fg("muted", ` in ${input.cwd}`);
      const hints = [input.model, input.mode, input.permission].filter(Boolean);
      if (hints.length) line += theme.fg("muted", ` (${hints.join(", ")})`);
      return new Text(line, 0, 0);
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const details = result.details as VibeToolDetails | undefined;
      if (isPartial) {
        const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const lines = [theme.fg("warning", statusSummary(details, true))];
        // Expanded, show the reasoning as it arrives: that is the only sign of
        // life during a long think, and it is what `thoughts` was counting.
        const reasoning = expanded ? previewText(details?.thinking ?? "", 600) : "";
        if (reasoning) lines.push(theme.fg("dim", `  ${reasoning}`));
        text.setText(lines.join("\n"));
        return text;
      }

      const lines: string[] = [];
      const status = context.isError ? "failed" : statusSummary(details, false);
      lines.push(theme.fg(context.isError ? "error" : "success", `${context.isError ? "✗" : "✓"} ${status}`));

      if (details?.toolCalls.length) {
        const shown = expanded ? details.toolCalls : details.toolCalls.slice(0, 3);
        for (const title of shown) lines.push(theme.fg("dim", `  · ${previewText(title, 100)}`));
        if (shown.length < details.toolCalls.length) {
          lines.push(theme.fg("dim", `  · +${details.toolCalls.length - shown.length} more`));
        }
      }

      const text = context.isError
        ? stripAnsi(result.content.map((item) => item.type === "text" ? item.text : "").filter(Boolean).join("\n"))
        : details?.text ?? "";
      if (expanded && details?.thinking) {
        const reasoning = details.thinking.trim();
        const body = reasoning.length > 1_500 ? `…${reasoning.slice(-1_500)}` : reasoning;
        lines.push(theme.fg("dim", body));
      }
      if (text) {
        const limit = expanded ? 4_000 : 400;
        const body = text.length > limit ? `${text.slice(0, limit).trimEnd()}…` : text;
        lines.push(theme.fg("toolOutput", body));
      }
      if (details?.truncated) lines.push(theme.fg("warning", "(output truncated at 60k characters)"));
      if (details?.cancelled) lines.push(theme.fg("warning", "(cancelled)"));

      return new Text(lines.join("\n"), 0, 0);
    },
  });

  pi.registerCommand("vibe", {
    description: "Inspect Vibe ACP status, or configure provider mode, permission, or session reset",
    handler: async (args, ctx) => {
      activeCwd = ctx.cwd;
      activeUi = ctx.ui;
      activeHasUI = ctx.hasUI;

      const parts = args.trim().split(/\s+/).filter(Boolean);
      const subcommand = parts[0]?.toLowerCase();
      const value = parts[1];

      if (subcommand === "reset") {
        await pool.reset(ctx.cwd);
        ctx.ui.notify("vibe: warm ACP session reset for this workspace", "info");
        return;
      }

      if (subcommand === "mode") {
        let next = value;
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select("Vibe provider approval mode", [
            "default (Vibe's config)",
            ...VIBE_MODES,
          ]);
          if (!picked) return;
          next = picked.startsWith("default") ? "default" : picked;
        }
        if (!next) {
          ctx.ui.notify(`vibe mode: ${providerSettings.mode ?? "default (Vibe's config)"}`, "info");
          return;
        }
        if (next === "default") {
          providerSettings.mode = undefined;
          ctx.ui.notify("vibe mode: reset to Vibe's default config", "info");
          return;
        }
        if (!VIBE_MODES.includes(next as (typeof VIBE_MODES)[number])) {
          ctx.ui.notify(`vibe: unknown mode "${next}" (expected: ${VIBE_MODES.join(", ")}, or default)`, "error");
          return;
        }
        providerSettings.mode = next;
        ctx.ui.notify(`vibe mode: ${next}`, "info");
        return;
      }

      if (subcommand === "permission") {
        let next = value;
        if (!next && ctx.hasUI) {
          const picked = await ctx.ui.select("Vibe provider permission policy", [
            "default (approve)",
            ...VIBE_PERMISSIONS,
          ]);
          if (!picked) return;
          next = picked.startsWith("default") ? "default" : picked;
        }
        if (!next) {
          ctx.ui.notify(
            `vibe permission: ${providerSettings.permission ?? "default (approve)"}`,
            "info",
          );
          return;
        }
        if (next === "default") {
          providerSettings.permission = undefined;
          ctx.ui.notify("vibe permission: reset to default (approve)", "info");
          return;
        }
        if (!VIBE_PERMISSIONS.includes(next as VibePermission)) {
          ctx.ui.notify(
            `vibe: unknown permission "${next}" (expected: ${VIBE_PERMISSIONS.join(", ")}, or default)`,
            "error",
          );
          return;
        }
        providerSettings.permission = next as VibePermission;
        ctx.ui.notify(`vibe permission: ${next}`, "info");
        return;
      }

      try {
        const doctor = await readVibeDoctor({
          cwd: ctx.cwd,
          command: process.env.VIBE_ACP_BIN,
          clientName: process.env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
        });
        const warm = pool.getStatus(ctx.cwd);
        const decision = pool.getLastDecision(ctx.cwd);
        const lines = [
          `agent: ${doctor.agent?.name ?? "unknown"} ${doctor.agent?.version ?? ""}`.trim(),
          `protocol: v${doctor.protocolVersion}`,
          `auth: ${doctor.authMethods.length ? doctor.authMethods.join(", ") : "none advertised"}`,
          `provider mode: ${providerSettings.mode ?? "default"} · permission: ${providerSettings.permission ?? "approve (default)"}`,
          warm
            ? `warm session: ${warm.sessionId} (${[warm.applied.model, warm.applied.mode, warm.applied.thinking].filter(Boolean).join(" / ") || "active"})`
            : "warm session: none",
        ];
        const modelCallUsage = formatUsage(warm?.cumulativeUsage);
        if (modelCallUsage) lines.push(`warm session model-call usage: ${modelCallUsage}`);
        // Why the last turn paid for a handshake or skipped one. The status bar
        // that showed this is overwritten by the next update.
        if (decision) lines.push(`last turn: ${describeSessionDecision(decision)}`);
        for (const option of doctor.configOptions) {
          const values = option.options?.map((choice) => choice.value) ?? [];
          lines.push(
            `option ${option.id}: ${String(option.currentValue ?? "")}` +
              (values.length ? ` (${values.length} choices)` : ""),
          );
        }
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`vibe: ${message}`, "error");
      }
    },
  });
}

/** Model-facing text: the reply, plus only the notes that change its meaning. */
export function modelFacingText(result: VibeRunResult): string {
  const notes: string[] = [];
  if (result.truncated) notes.push("output truncated at 60k characters");
  if (result.cancelled) notes.push("cancelled");
  else if (result.stopReason && result.stopReason !== "end_turn") {
    notes.push(`stopped: ${result.stopReason}`);
  }
  // A swapped model or mode changes what the reply means; the model must see it.
  for (const change of result.adjusted ?? []) {
    notes.push(`vibe kept ${change.option} "${change.applied}" (requested "${change.requested}")`);
  }
  const usage = formatUsage(result.usage);
  const duration = formatDuration(result.durationMs);
  const applied = [result.applied.model, result.applied.mode, result.applied.thinking].filter(Boolean);
  const summary = [applied.join(" "), usage, duration].filter(Boolean).join(" · ");
  if (summary) notes.push(`vibe: ${summary}`);

  const body = result.text.trim();
  if (!body) {
    return `Vibe returned no message text (${result.stopReason}).` + tail(notes);
  }
  return body + tail(notes);
}

function tail(notes: string[]): string {
  return notes.length ? `\n\n[${notes.join("; ")}]` : "";
}

/** Last line of reasoning, shown while Vibe has not written a reply yet. */
function thinkingTail(progress: VibeProgress): string {
  const reasoning = progress.thinking?.trim() ?? "";
  if (!reasoning) return "";
  return `thinking: ${previewText(reasoning, 160)}`;
}

function resolveCwd(requested: string | undefined, fallback: string): string {
  const raw = requested?.trim();
  if (!raw) return fallback;
  // Built-in tools accept a leading @; custom tools must strip it themselves.
  const cleaned = raw.startsWith("@") ? raw.slice(1) : raw;
  return resolve(fallback, cleaned);
}

/**
 * `PI_VIBE_ACP_IDLE_REAP_MS` tunes how long a warm worker may sit unprompted.
 * `0` keeps it open, for measuring the cost of a cold start.
 */
function readIdleReapMs(): number | undefined {
  const raw = process.env.PI_VIBE_ACP_IDLE_REAP_MS?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function clampSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return DEFAULT_TIMEOUT_SECONDS;
  return Math.min(3600, Math.max(5, Math.round(seconds)));
}
