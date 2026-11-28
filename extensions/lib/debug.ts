import { appendFileSync } from "node:fs";

/**
 * Opt-in event log, enabled by `PI_VIBE_ACP_DEBUG=<path>`.
 *
 * The extension's hard problems are all "what happened during those seconds?",
 * and a turn leaves no trace of its own: the status bar is overwritten, and the
 * agent's frames are gone once consumed. Writing what was decided — handshake
 * timings, warm-session reuse or rebuild, silence — makes a report reproducible
 * instead of anecdotal. Off unless the variable is set, and never throws.
 */
export function debugLog(event: string, data: Record<string, unknown> = {}): void {
  const target = process.env.PI_VIBE_ACP_DEBUG?.trim();
  if (!target) return;
  try {
    appendFileSync(target, `${JSON.stringify({ at: new Date().toISOString(), event, ...data })}\n`);
  } catch {
    // A debug log must never break a turn.
  }
}
