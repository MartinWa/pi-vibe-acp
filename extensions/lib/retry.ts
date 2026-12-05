import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { VIBE_API_ID, VIBE_PROVIDER_ID } from "./provider-models.js";

/**
 * Whether Pi would replay a failed turn that carried this message.
 *
 * Pi auto-retries a turn when the failed assistant message's text looks like a
 * transient provider or transport error, and it reads nothing else: there is no
 * status code or error class on the contract, so the wording in `errorMessage`
 * is the whole decision. This extension never leans on that to ask for a retry;
 * it asks so it can refuse one. A turn the agent already accepted is not
 * replayable, and refusing means producing a message Pi reads as final.
 *
 * Ask Pi rather than copy its pattern list, which grows with every pi-ai
 * release; `tests/retry-classification.test.ts` pins where each failure lands.
 */
export function piRetriesFailure(errorMessage: string): boolean {
  const message: AssistantMessage = {
    role: "assistant",
    content: [],
    api: VIBE_API_ID,
    provider: VIBE_PROVIDER_ID,
    model: "",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 0,
  };
  return isRetryableAssistantError(message);
}
