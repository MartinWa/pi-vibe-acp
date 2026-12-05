# Changelog

## [Unreleased]

## [0.4.0] - 2026-12-05

- Reuse a warm agent only when it was launched the same way. The pool keyed
  sessions by working directory alone, so a turn that asked for a different
  `VIBE_ACP_BIN`, a different argument list, a different `PATH`/`HOME`/
  `XDG_CONFIG_HOME`/`VIBE_HOME`, or a different ACP client name or version was
  served by the agent already running from the old launch. The profile is now part of the
  compatibility check, and a mismatched session is closed and disposed before
  its replacement starts. The profile matches what the agent was actually
  spawned with: an omitted `env` means `process.env`, and the client name is the
  one `initialize` announced. Windows launch environment keys are compared
  case-insensitively.

- Close a warm worker that nothing prompts. Staying on a `vibe/*` model used to
  hold an agent (160-280 MB) for the life of the Pi session; a worker idle for
  fifteen minutes is now reaped through the same disposal path as `/vibe reset`,
  restoring the model and thinking level it changed. `PI_VIBE_ACP_IDLE_REAP_MS`
  tunes the window (`0` disables it).

- Give a bridged action parked on Pi its own deadline instead of stretching the
  prompt's inactivity window to two hours. Vibe waiting on Pi — or on an
  approval dialog — is not a silent agent, so that clock is paused and a
  30-minute parked deadline takes over; an expired one fails the action and
  closes the worker. The prompt's 2h hard ceiling is unchanged.

- Serialize worker disposal with the next open in the same workspace. A reap or
  a parked deadline removes the session before its teardown has restored
  `~/.vibe/config.toml`, so a prompt arriving in that window could snapshot (and
  later restore) the value the closing worker was still putting back.

- Never let Pi replay a turn whose prompt was already sent. Pi auto-retries on
  the text of the failed assistant message alone, so a dropped connection, an
  inactivity timeout, or a broken pipe after `session/prompt` used to look
  transient even though Vibe may have written files or run commands before
  reporting anything. Those failures now say they are not retried, in words Pi
  reads as final, and the dead session is dropped instead of resumed. Turns that
  fail before the prompt is sent keep their existing wording. Tests pin both the
  pre-dispatch classifications and the post-dispatch refusal, including a drop
  with zero updates and a stage string that reads as a retryable status.

- `/vibe` now says why the last turn kept or rebuilt its warm ACP session:
  reused, resumed after a delegated action, adopted a prewarmed agent, cold
  start, transcript divergence, changed client tools, or an abandoned or expired
  parked turn, and whether the session then closed after a cancel, timeout, or error.
  The decision was already visible in `PI_VIBE_ACP_DEBUG` logs but not on
  screen. This is diagnostics only: the reuse predicate and rebuild rule are
  unchanged, and the line is a fixed reason vocabulary with no prompts,
  transcript messages, environment values, agent error text, or capability
  fingerprints.

- Keep each step's reasoning above its own text on multi-step provider turns.
  When Vibe reasons again after narrating a step, the open text block now closes
  before the next thinking block starts, so later text lands in its own block
  under that step's reasoning instead of appending to the earlier narration, and
  a trailing thought no longer triggers the empty-reply fallback.

- Reset `session/prompt`'s inactivity timeout on updates and supported requests
  for the same session. A separate 2h hard limit stops prompts even if the
  agent stays active and reports that limit separately from inactivity.

- Keep provider cache reads in `/vibe`'s model-call totals, separate from Pi's
  context occupancy. Added regression coverage for turn-wide usage that fits
  inside the occupancy but cannot be attributed to one model call.

## [0.3.5] - 2026-12-02

- Token counts no longer understate every turn after the first. `vibe-acp`
  3.2.0 reports this turn's usage and the session's cumulative counters
  separately (mistralai/mistral-vibe#1447); the bridge treated both as totals,
  so `/vibe`'s warm-session line showed one turn's input and output next to the
  session total, and a second turn of similar size reported zero new tokens.
  The prompt result is now folded onto the counters instead of replacing them.
  Agents that still echo session totals are recognised and handled the same way.
- For the API-versus-allowance check, trust the Mistral dashboard balances;
  `/vibe` reports what the agent said, not what the account was billed.

## [0.3.3] - 2026-11-30

- Fix Vibe provider turns that appeared to fill Pi's context window and triggered
  unnecessary compaction. Pi now receives actual context occupancy, not the
  sum of tokens processed across Vibe's model calls. `/vibe` shows model-call
  usage separately.
- Discover context limits from ACP without sending a prompt. The bundled
  defaults now match the verified limits for Mistral Large 4 and Medium 3.5.
- Old chats can show the inflated count until the next successful Vibe reply.
  To avoid a compaction based on that old count, disable automatic compaction
  for one reply with the fixed provider, then re-enable it.

## [0.3.2] - 2026-11-28

- A finished `vibe` tool call returns before `session/close` or process exit.
  Pi drains both on shutdown, so even an unresponsive close cannot hold the
  result or cancellation message.
- ACP startup and configuration requests default to 30s instead of 120s.
  Timeout errors distinguish startup, configuration, and prompt failures;
  the debug log records the timed-out ACP method. Prompt deadlines are unchanged.
- A provider turn waiting for prewarm or another turn can be cancelled without
  interrupting the other work or letting later turns jump the queue.
- Resetting or switching away from Vibe cancels an in-flight prewarm and waits
  for the child to exit instead of leaving it alive until the handshake times out.

## [0.3.1] - 2026-11-28

Fixes the failure that reads as "it hangs, feels slow, and shows no thinking":
both paths were silent while Vibe worked.

- Stream the model's reasoning instead of discarding it. Reasoning arrives as
  `agent_thought_chunk` seconds before any reply text, and the `vibe` tool
  counted those chunks (`thoughts`) and threw the text away, so a long think was
  a blank tool call. The reasoning is now kept (bounded) in
  `details.thinking`, previewed in the pending line, and shown when the call is
  expanded.
- Say what is happening, the whole time. The pending call reports its stage
  (`starting vibe-acp`, `thinking`, `running tools`, `replying`) and reports
  silence (`silent 12s`) once nothing has arrived for 5s. A heartbeat keeps the
  line alive through the cold-start handshake, which is where the dead air
  actually is: 6.5s measured for a tool call, 3s for a provider's first turn in
  a workspace.
- Provider turns name their stage in the status bar (`vibe · starting`,
  `vibe · thinking`, `vibe · replying`) and report a quiet agent every 10s
  (`vibe · silent 40s`) instead of showing nothing until the first token.
- A `timeoutSeconds` deadline now names the silence it ended ("no update from
  the agent for 12m after agent_thought_chunk") instead of implying a slow
  model that may still be working.

Measured on a real 14.7s tool turn against Vibe 3.1.5: 37 progress updates where
the previous build emitted one or two, the first at 0ms, with 56 reasoning
chunks (3.3k characters) surfaced and the 6.5s cold-start gap reported as
silence rather than as nothing.

- Warm start: selecting a `vibe/*` model, or starting a session on one, opens
  the agent in the background so the handshake (spawn, `initialize`,
  `session/new`, first config write) no longer lands inside the first turn. A
  turn adopts the prewarmed session instead of paying it again, concurrent
  prewarms are deduplicated, a prewarm racing a turn still yields one agent, a
  failed prewarm is silent, and a prewarm in flight when the pool resets cannot
  resurrect a session. Switching to another provider closes the warm agent,
  which costs 160-280 MB. `PI_VIBE_ACP_NO_PREWARM=1` opts out.
- Snap a thinking level the model does not offer to the nearest one it does,
  using Pi's own clamping rule, instead of sending nothing and leaving the agent
  at whatever `~/.vibe/config.toml` persisted. Verified live: `--thinking
  minimal` on `mistral-large-4-0` (low/medium/high) now sends `low`, where it
  previously ran at the model's stored `medium`; the stored value is still
  restored afterwards.
- Measure silence from the prompt, not from the last thing the agent said.
  Without the reset, the first status check of any turn that followed a pause
  reported the pause: `vibe · silent 3m` half a second into a turn the agent had
  not started thinking about.
- `PI_VIBE_ACP_DEBUG=<path>` records handshake timings and every session
  decision (adopt, reuse, rebuild, discard) as JSON lines, so a slow turn can be
  diagnosed from a log instead of from memory.

## [0.3.0] - 2026-11-28

- Stop opening a permission dialog for every action Vibe takes. Provider turns
  now default to `permission: "approve"`, matching Pi's own posture: Pi does not
  ask before each tool call, so a Vibe turn does not either. `deny` remains
  available, and `ask` keeps a dialog per pattern.
- `permission: "ask"` now takes the session-scoped grant the dialog names, so
  approving an action stops the identical request from returning on the next
  turn, and the dialog shows the requirement Vibe only describes in option
  metadata (`outside workdir (/etc/hostname)`).
- Add an opt-in ACP client-tool bridge (`PI_VIBE_ACP_CLIENT_TOOLS=1`): an agent
  that delegates writes and shell commands runs them through Pi's `write` and
  `bash` tools, with Pi's approvals and rendering, and the parked request is
  answered from Pi's real result. `vibe-acp` 3.1.5 never delegates, so the flag
  is off by default and inert there; it is covered offline against a fake agent.
  Vibe-native permission requests still obey the configured policy, even with
  the bridge opted in. A malformed write fails instead of reporting a write that
  never happened, truncated command output is reported as truncated rather than
  passed off as the whole result, and the terminal table is bounded.
- Stop forwarding Pi's tool inventory to Vibe. The provider used to send Pi's
  whole system prompt, whose `<tools>` and `<mcp_servers>` sections list Pi
  tools (`read`, `bash`, `edit`, `agy_*`, codemode) and their rules. Vibe has
  none of those, so the model was described a harness it was not in and its own
  tools went unmentioned. The `rules` section (how to call those tools) and the
  `docs` index (Pi's own documentation) are dropped for the same reason;
  `preamble`, `cwd`, `skills`, and `project_context` still reach Vibe. Project instructions, skills, and cwd still apply, and
  a `<pi_acp_runtime>` note now states that Pi supplies no tools and only shows
  the reply.

## [0.2.0] - 2026-11-28

Mistral Vibe is now a Pi model provider as well as a delegation tool: with
`vibe-acp` installed, `vibe/*` models show up in `/model` and behave like any
other Pi model.

- Mistral Vibe models appear in `/model` with per-model thinking levels
  discovered live over ACP, `agent_thought_chunk`/`agent_message_chunk`
  streamed as Pi thinking and text deltas, live tool activity in the status
  bar, and Pi confirmation dialogs for Vibe's permission requests.
- Consecutive turns in one Pi conversation reuse the warm `vibe-acp` session
  and send only the incremental prompt delta; a branch switch, compaction, or
  `/vibe reset` starts a fresh session. Per-turn token counts are subtracted
  from Vibe's session-cumulative usage so Pi reports this turn, not the session.
- Concurrent turns in one workspace are serialized. One ACP session cannot take
  two prompts at once, so an unserialized pair lost one turn's updates and then
  hung waiting for a reply that could never arrive.
- Discovery probes each model's thinking levels on a scratch session and then
  restores the user's own model, so listing models never edits
  `~/.vibe/config.toml`; closing a warm session likewise restores the model and
  thinking level that were persisted before it, so a Pi session on `vibe/*`
  does not permanently change the `vibe` CLI default.
- Thinking is only sent to Vibe when Pi picked a level, so a turn without an
  explicit level no longer resets the user's persisted choice to `off`.
- `/vibe` gains `mode`, `permission`, and `reset` subcommands; bare `/vibe`
  still prints the doctor report, now including warm session status.
- `npm run test:live:provider` adds a two-turn live check of the provider path:
  incremental deltas and, on the second turn, the same ACP session billed only
  the delta rather than a replayed transcript.

## [0.1.1] - 2026-11-27

- Clarify that client permission policy only affects requests Vibe sends to Pi.
  Resolve permission requests to their tool titles, decline unidentified actions,
  and never select permanent grants.
- Show failed tool calls and their error messages in Pi. Let the cancellation
  grace window take precedence over a turn timeout once cancellation starts.
- The three-turn `npm run test:live` now checks an approval and its filesystem
  effect, and requires the mid-turn cancellation to start after text arrives.
- The changelog collapses the first release under one dated `0.1.0` heading.
  Everything it listed had shipped, so `[Unreleased]` was claiming published
  work was still pending.

## [0.1.0] - 2026-11-26

Initial release: a `vibe` tool that delegates one self-contained task to Mistral
Vibe's own agent over ACP (`vibe-acp`), plus a `/vibe` doctor command.

- ACP client over stdio with newline-delimited JSON-RPC: every request settles
  on response, timeout, abort, agent exit, or dispose — never hangs.
- Permission control: `deny` (default), `ask` (interactive), `approve`, mapped
  onto Vibe's tool-permission requests; no filesystem, terminal, or MCP
  capabilities are advertised, so Vibe cannot borrow Pi's authority.
- Session options: `mode` (Vibe approval policy), `model`, `thinking`, with a
  clear error listing valid values when Vibe refuses one.
- Streaming progress to the TUI, Vibe token counts in `details.usage` rather
  than Pi's usage, 60k reply cap, 900s default turn budget, and cancellation
  that gives the agent a grace window before teardown.
- Actionable failures: missing `vibe-acp` explains installation, missing
  credentials explain `vibe --setup`, timeouts say the turn may still be live.
- Offline test suite against a scripted ACP agent, plus a live smoke test.
- Metering: Mistral confirmed that `vibe-acp` sessions stay on the Vibe
  allowance whichever editor launches them (see `docs/metering.md`).

### Hardening before the first publish

- A `cwd` that does not exist is reported as such, instead of as "vibe-acp is
  not installed": Node raises the same `ENOENT` for a bad cwd and a missing
  binary.
- A blank `VIBE_ACP_BIN` is treated as unset rather than crashing `spawn`, and
  startup failures are translated like turn failures instead of leaking raw
  errors.
- `permission: "ask"` selects the once-only grant whenever Vibe offers one,
  whatever order Vibe lists the options in, and says the grant is session-wide
  when that is all that is on offer.
- Tests: assert that no client capabilities are advertised, and cover grant
  preference, blank command overrides, a missing cwd, startup-failure
  translation, the abort grace window, and startup cancellation.
- `mode` is set with `session/set_mode` for agents that expose modes without a
  `mode` config option; Vibe itself exposes the config option, so this is the
  fallback path.
- `session/set_config_option` sends `type: "id"` for string values, per ACP
  ("select" is not a valid value type). Verified against `vibe-acp` 3.1.5,
  which accepts both.
- Cancellation is wired through `initialize`, `session/new`, and option
  handling, so an abort during startup lands at once (no grace window, since
  those requests have no cancel notification) and reports a cancelled run. An
  already-aborted signal does not start Vibe at all.
- Token counts survive partial reports: an update carrying counts without a total
  is kept instead of discarded, and a later report never shrinks the total.
- `details.applied` reports the value Vibe confirmed in its response, not the
  one requested, since an agent may adjust it; when it differs, the tool result
  tells the model which option Vibe kept.
- `/vibe` translates startup failures (such as a missing binary) like the tool.
- `session/close` is only called when the agent advertises
  `sessionCapabilities.close`, as ACP v1 requires.
