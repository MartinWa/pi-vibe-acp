import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createVibeProvider } from "../../extensions/lib/provider.ts";
import { VibeSessionPool } from "../../extensions/lib/provider-session.ts";
import { FAKE_AGENT } from "../helpers.ts";

export const MODEL = "mistral-large-4-0";

export default function (pi: ExtensionAPI): void {
  const pool = new VibeSessionPool();
  pi.registerProvider(createVibeProvider({
    pool,
    getCwd: () => process.cwd(),
    getSettings: () => ({ permission: "deny" }),
    args: [FAKE_AGENT, "--behavior", "provider-context", "--model-id", MODEL],
  }));
  pi.on("session_shutdown", () => pool.reset());
}
