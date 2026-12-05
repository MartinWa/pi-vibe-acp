# pi-vibe-acp

Mistral Vibe for [Pi](https://pi.dev), over the
[Agent Client Protocol](https://agentclientprotocol.com/overview/clients) (`vibe-acp`).

Works in two ways:

1. **Pi-native provider (`vibe`)**: Mistral Vibe models (`mistral-large-4-0`, `mistral-medium-latest`, `zai-glm-5-3`, `deepseek-v4-1-flash-1017`, etc.) appear directly in Pi's `/model` picker with per-model thinking levels, live streaming, and warm multi-turn ACP session reuse.
2. **Delegation tool (`vibe`)**: hand a self-contained task to `vibe-acp` from any other model in Pi; Vibe runs its own agent loop with its own tools in the given directory and returns its final message plus token counts.

```text
pi (/model → vibe/*) ── warm ACP session ──▶ vibe-acp ──▶ Mistral models
pi (vibe tool)       ── one-shot ACP run ──▶ vibe-acp ──▶ Mistral models
```

## Why

Two independent reasons, useful separately:

- **A second harness, not a second model provider.** Some tasks want a different
  agent loop (Vibe's approval policies, its own tool allowlists, its own
  session journal). This exposes that loop as one tool.
- **Metering surface.** From 1 December 2026 Mistral counts usage made through
  "third-party coding tools or harnesses" against the monthly free API
  allowance instead of the Vibe allowance. ACP sessions are served by Mistral's
  own `vibe-acp`, and Mistral has confirmed that they keep drawing from the
  Vibe allowance whichever editor launches them
  (see [metering](#metering) and [docs/metering.md](docs/metering.md)).

## Requirements

- Pi with extension support (this package declares `pi.extensions`).
- Mistral Vibe installed, so `vibe-acp` is on `PATH`
  (`uv tool install mistral-vibe` or the official installer). uv installs into
  `%USERPROFILE%\.local\bin` on Windows and does not edit your shell, so add
  that directory to `PATH` yourself. On a Python newer than 3.12, the install
  fails building `tree-sitter` (no wheel yet): pin with
  `uv tool install --python 3.12 mistral-vibe`.
- Vibe signed in: run `vibe --setup` once, or export `MISTRAL_API_KEY`.
  The extension reuses Vibe's own credential store; it never reads your key.

## Install

```bash
pi install ./pi-extensions/pi-vibe-acp          # add to settings
pi -e ./pi-extensions/pi-vibe-acp              # or try it for one invocation
```

## Use

### As a Pi model provider (`/model`)

When `vibe-acp` is on `PATH` (or `VIBE_ACP_BIN` is set), the `vibe` provider is
automatically available in `/model`.

- **Live model discovery**: models, supported thinking levels, and reported
  context limits are queried directly from `vibe-acp`, without sending a model
  prompt. When a limit isn't reported, Pi uses the bundled model default.
- **Warm ACP sessions**: consecutive turns in the same Pi conversation reuse
  the live `vibe-acp` session and send only the incremental delta, computing
  per-turn token deltas from Vibe's session-cumulative usage counters. A branch
  switch, compaction, or `/vibe reset` starts a fresh session cleanly.
- **Thinking levels follow the model, not your config file**: the level Pi shows
  is the level that runs. A level the model does not offer is clamped to the
  nearest one it does (Pi's own rule: upward first, then downward) instead of
  sending nothing and silently using whatever `~/.vibe/config.toml` persisted —
  which is how "minimal" used to run at the model's stored `medium`. Leaving Pi
  at `off` still omits the option, so a preference set in the Vibe CLI survives.
- **Permissions like Pi's own tools**: a provider turn does not open a dialog
  per action. Requests default to `approve`, the same posture Pi takes for its
  own tool calls; `ask` restores a dialog per action pattern, and `deny` refuses
  them. Set it with `/vibe mode`, `/vibe permission`, or the env vars
  `PI_VIBE_ACP_MODE` / `PI_VIBE_ACP_PERMISSION`.
- **Vibe's own tool loop**: Vibe decides and executes tool work with its own
  tools, so Pi's tool inventory is not forwarded. Pi sends the project
  instructions (AGENTS.md, skills, cwd) and a note stating that Pi supplies no
  tools. Pi's tool list, MCP inventory, Pi-tool rules ("always pass a reasoning
  phrase to bash", codemode batching) and Pi's docs index are dropped, because
  the model cannot act on any of it and it buries the tools Vibe really has.

What you see in Pi is Vibe's text. Its tool calls are not Pi tool calls, so they
appear as a status-bar line while a turn runs rather than as `bash`/`read`/`edit`
blocks. The status bar names the stage (`vibe · starting`, `thinking`,
`replying`, or the tool Vibe is running) and reports silence when nothing has
arrived for a while (`vibe · silent 40s`) instead of leaving the screen still.
If you want Pi to own the tool loop — every action rendered and approved
by Pi — use `pi-claude-code`-style providers; ACP agents bring their own.

Commands:
- `/vibe` — print agent identity, protocol version, provider settings, warm session status, why the last turn reused or rebuilt it, and session options (no prompt, no token spend).
- `/vibe mode [ask|accept-edits|smart-approve|auto-approve|default]` — set or pick Vibe's approval policy for provider turns.
- `/vibe permission [deny|ask|approve|default]` — set or pick how provider turns answer Vibe's permission requests.
- `/vibe reset` — close and clear the warm ACP session for this workspace.

### As a delegation tool (`vibe`)

The tool is called `vibe`. Its prompt must be self-contained: Vibe cannot see
Pi's conversation.

```jsonc
{
  "prompt": "In packages/api, find why the health check times out and fix it. Run the test suite when done.",
  "cwd": "packages/api",
  "permission": "approve",
  "mode": "accept-edits",
  "timeoutSeconds": 900
}
```

| Parameter | Default | Meaning |
|---|---|---|
| `prompt` | — | Task for Vibe. Required. |
| `cwd` | current dir | Working directory for the Vibe session. A leading `@` is stripped. |
| `permission` | `approve` | How to answer Vibe's tool-permission requests: `approve` (no dialog), `ask` (prompt per pattern, needs a UI), `deny`. |
| `mode` | Vibe's config | Vibe approval policy for the session: `ask`, `accept-edits`, `smart-approve`, `auto-approve`. |
| `model` | Vibe's config | Vibe model alias, e.g. `mistral-large-4-0`. |
| `thinking` | Vibe's config | `off`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `timeoutSeconds` | `900` | Inactivity timeout in seconds, 5–3600 (resets on agent activity, 2h hard cap). |

The pending call reports what Vibe is doing — `starting vibe-acp`, `thinking`,
`running tools`, `replying`, and `silent 12s` when the agent has gone quiet. The
model's reasoning streams into that line and is kept in `details.thinking`, so
open the call (expanded) to read it while Vibe works and after it finishes.
Vibe sends reasoning as `agent_thought_chunk`; there is no separate flag to
enable it.

`/vibe` prints the agent's identity, protocol version, advertised auth methods,
and session options (no prompt, no token spend).

It also prints why the last turn kept or rebuilt its warm session:

```
last turn: reused · the transcript continued the warm session, so only the delta was sent · 4s ago
last turn: rebuilt · Pi's client tools changed, which is only negotiated at startup · 12s ago
last turn: rebuilt · no warm session: the previous one closed after its prompt timed out · 2m01s ago
```

A reuse costs nothing; a rebuild pays the handshake and loses the agent's prompt
cache, so the reason it happened is worth keeping — the status bar is overwritten
by the next update. Reasons covered: resumed after a delegated action, reused,
adopted a prewarmed agent, cold start, transcript divergence (system prompt,
earlier message, or the last reply changed), changed client tools, a changed
launch profile, idle expiry, an unsuccessful open, or an abandoned parked turn.
It also reports whether the turn's session was then closed by a
cancel, timeout, or error.

This is a report about decisions the provider already made; it changes none of
them. The text is a fixed vocabulary — no prompts, transcript messages,
environment values, agent error text, or capability fingerprints, because
`/vibe` output is what ends up in a bug report.

## Permissions

Vibe's own policy (`mode`) and its configured allowlists decide which
actions run without asking Pi. For example, `accept-edits` can write files
without sending a request. **`permission: "deny"` cancels the requests Pi
receives; it does not make the session read-only.** Use OS-level isolation
when you need to enforce filesystem restrictions.

Provider turns default to `permission: "approve"`, the same posture as Pi's own
tools: Pi does not open a dialog before every tool call, so Vibe's turns do not
either. `deny` is available when you want every request refused.

For interactive review, set `mode: "ask"` and `permission: "ask"`. Each dialog
names the pattern the approval covers, and approving it takes Vibe's
session-scoped grant for that pattern, so the same action does not ask twice.

## Delegating Vibe's actions to Pi (opt-in, inert on 3.1.x)

`PI_VIBE_ACP_CLIENT_TOOLS=1` advertises `fs.writeTextFile` and `terminal` at
`initialize`, so an agent that delegates its file and shell work runs it through
Pi's `write` and `bash` tools instead: Pi's approvals, Pi's sandbox, Pi's
rendering. The request is parked, emitted as a real Pi tool call, and answered
only when Pi reports the result, which resumes the same Vibe turn.

`vibe-acp` 3.1.5 **does not use it**. Its harness runs file and shell tools
against a native executor that has no client mode, and no setting enables one,
so Vibe keeps writing and running commands itself however the client advertises
(this was verified against the live agent: the turn reports no tool calls, and
the file appears with Vibe's own tool activity). Advertising is inert, not
harmful: the smoke test asserts a turn still completes and still produces its
file either way. The flag does not auto-approve Vibe-native tools: Vibe's own
permission requests still follow `/vibe permission` and the configured policy.
The flag exists so a future agent that does delegate gets Pi's tools with no
code change; the path is covered offline against a spec-conformant fake agent.

Delegation reads are deliberately excluded. ACP has no "read only this much"
contract and Pi's `read` truncates at 50 KB, so content truncated on the way to
the model could be written back over the real file.

Without the flag the client advertises no filesystem, terminal, elicitation, or
MCP capabilities, so Vibe uses its own tools and cannot borrow Pi's authority. If an
agent asks anyway, the request is refused with JSON-RPC `-32601`. A test asserts
`clientCapabilities` stays empty.

`ask` declines unidentified tool calls instead of asking you to approve them
blindly. Both `ask` and `approve` prefer a session grant and never select a
permanent one, which would rewrite your Vibe config.

## What changes in your Vibe install

Setting `mode` applies to the session only. Setting `model` or `thinking` goes
through Vibe's config mutation, which **persists** to `~/.vibe/config.toml` —
exactly as choosing a model in Vibe's own UI does. Pass them only when you want
that to stick.

ACP exposes no session-scoped model option, so provider turns have to go
through the same mutation. Two guards keep that off your CLI defaults:

- Model *listing* probes each model's thinking levels on a scratch session and
  then restores your original model, so opening `/model` changes nothing.
- Closing a warm session restores the model and thinking level that were
  persisted before it — every `/vibe reset`, session end, idle reap, and abort.
  While a Pi session runs on a `vibe/*` model, `~/.vibe/config.toml` names that
  model; it goes back when the session does. A worker opened while an old one is
  still restoring waits for that write instead of reading the value it is
  replacing.

Thinking is only sent when Pi actually picked a level. With no level selected,
Vibe keeps whatever it had, instead of being reset to `off`.

## Metering

Mistral support confirmed in writing (25 November 2026) that a session served
by `vibe-acp` keeps drawing from the Vibe allowance after 1 December 2026, no
matter which editor launched it: what counts is that Vibe is the agent, not the
ACP client name or version the editor declares. Headless `vibe -p` counts the
same way. Only a tool that calls the models with your Vibe key directly moves
to the API allowance.

The classification still happens server-side, so [docs/metering.md](docs/metering.md)
keeps a cheap monthly cross-check: one sized turn after the reset, compared
against both balances. This extension's `details.usage` supplies the token
counts that check needs.

## Token accounting

Two paths, two rules, because the model attribution differs.

**Provider turns** on `vibe/*` report context occupancy in Pi's usage fields.
The provider uses Vibe's context reading, or estimates from Pi's transcript if
Vibe doesn't report it. A single Vibe turn can make many model calls;
summing their usage would inflate Pi's context meter and trigger unnecessary
compaction. A turn's cached reads cannot be assigned to the last model call
from these counters, even if the turn's usage fits inside the context. See
`/vibe` for warm-session model-call totals, including reported cache reads, and
use the dashboard as the billing record.

Older saved sessions can still show the inflated count until the next successful
Vibe reply. If you're resuming one and want to avoid a compaction based on the
old count, turn off automatic compaction for one Vibe reply, then turn it back on.
No session history needs to be edited.

**Tool calls** are a different model's work happening inside Pi's turn, so
Vibe's counts land in the tool result's `details.usage` (input/output/total,
plus cache reads when reported), deliberately **not** in Pi's `usage` field: Pi
would add them to its own session totals and bill them against the wrong model.
Reports that carry counts without a total are kept rather than dropped, and
`details.applied` reports the value Vibe confirmed, not the one requested; if
Vibe kept a different model or mode, the tool result says so.

## Limits

- Replies are capped at 60k characters for the model-facing content; the tail
  is dropped and `details.truncated` is set.
- A turn fails after `timeoutSeconds` without activity for its session and
  reports the silence ("no update from the agent for 12m"). Separate from
  inactivity, a prompt hits a 2h hard limit even if the agent is still active.
  The tool tears down the agent after either timeout.
- A provider turn parked on a bridged Pi action runs on its own 30-minute clock
  instead of the inactivity one: Vibe is blocked on Pi — which may be waiting on
  your approval — so its silence there is expected. The same holds while a
  permission dialog is open. Either way the prompt's 2h ceiling still applies,
  and an expired parked deadline fails the action with an error and closes the
  worker rather than holding an agent nobody can resume.
- A warm worker nothing has prompted for 15 minutes is closed, so leaving
  `/model` on Vibe for hours does not hold a 160-280 MB agent. Set
  `PI_VIBE_ACP_IDLE_REAP_MS` to change the window; `0` keeps it open.
- A cold start costs seconds before the first token: `vibe-acp` boots, creates a
  session, and applies model/thinking options. Measured on Vibe 3.1.5 that was
  ~6.5s for a tool call and ~3s for the provider's first turn in a workspace.
  Progress is reported throughout, and later provider turns reuse the warm
  session and skip it.
- A turn whose prompt was already sent is never replayed automatically. Once
  `session/prompt` leaves this client, Vibe can write files or run commands
  before it reports anything, so a failure with no output still might have done
  work: the error says it is not retried and Pi starts no second attempt.
  Failures before the prompt is sent (spawn, handshake, applying options) keep
  their own wording and whatever Pi makes of it; an abort, a rejected prompt, or
  the 2h hard limit is final because a replay cannot change the answer.
- A finished tool call returns its answer before the agent process has exited
  (measured 1.45s of shutdown). `session_shutdown` waits for any shutdown still
  in flight, so nothing is left behind.
- Cancellation sends `session/cancel`, waits up to 5s for the agent to stop
  cleanly, then tears the process down. Cancelling during startup (before the
  turn begins) is honoured too, and reports a cancelled run rather than a
  timeout.
- One session per tool call. The tool does not resume: Vibe's journals live in
  `~/.vibe`, not in Pi's session tree. The provider does keep one warm session
  per workspace, but only while the Pi transcript still matches what Vibe has
  been told, and only while the agent was launched the same way. A different
  binary, arguments, `PATH`/`HOME`/`XDG_CONFIG_HOME`/`VIBE_HOME`, or ACP client name is a
  different launch, so the old agent is closed and replaced instead of reused.
- Warm agents are not capped by count yet: every workspace you talk to keeps one
  running until it is replaced or reset. Bounding the pool means evicting an
  agent the user did not touch, and disposal restores the model/thinking levels
  that session changed in Vibe's own config, so it needs that teardown reworked
  first — tracked as a follow-up in `VibeSessionPool`.

## Development

```bash
npm install
npm test                  # offline, against tests/fake-agent.mjs
npm run typecheck
npm run test:live          # real vibe-acp, spends three minimal turns
npm run test:live:provider # real vibe-acp, spends two minimal turns
```

`test:live` costs three turns because it checks the paths the offline suite can
only prove against a scripted agent: a plain answer, an approved tool call
(checked via a permission callback and a marker file written in a scratch
directory), and a mid-turn cancel that must start after assistant text arrives,
finish within the abort grace window, and leave no direct child process behind.

`test:live:provider` drives the provider the way Pi does: it asserts text reached
the stream incrementally rather than at the end, and that a second turn in the
same transcript kept the same ACP session and billed only its own delta out of
the cumulative total. `PI_VIBE_LIVE_MODEL` picks the model (default:
`mistral-medium-latest` or another fast one).

`PI_VIBE_ACP_CLIENT_NAME` overrides the ACP client identity (default `pi`),
which is the knob the metering experiment in [docs/metering.md](docs/metering.md)
uses to test whether client identity affects billing.

`PI_VIBE_ACP_DEBUG=<path>` appends one JSON line per decision: handshake timings,
whether a turn adopted, reused, or rebuilt a session, silence, and turn
boundaries. Off unless set. This is what to attach to a bug report about a turn
that felt stalled — the status bar is overwritten by the next update and the
agent's frames are gone once consumed.

`PI_VIBE_ACP_NO_PREWARM=1` disables the warm-agent handshake described next, and
`PI_VIBE_ACP_IDLE_REAP_MS` sets how long a warm worker may sit unprompted before
it is closed (default 900000; `0` never reaps).

### Warm start

Selecting a `vibe/*` model (or starting a session on one) opens the agent in the
background: spawn, `initialize`, `session/new`, and the first config write cost
2.5-2.8 s measured on Vibe 3.1.5 and produce no output. Doing that during the
idle time before your first prompt moves it off the turn. When a prompt arrives
immediately — `pi -p`, a script — total time is unchanged, because the same work
just happens concurrently and the turn waits for it. Switching to another
provider closes the warm agent, which costs 160-280 MB while open — and so does
leaving it unprompted for fifteen minutes with Vibe still selected.

The offline suite drives a scripted ACP agent that can misbehave on purpose
(unparsable frames, a dying process, a hung prompt, an unadvertised client
method), so transport failures are covered without touching Mistral.

## Releasing

Pushing a `v*.*.*` tag publishes through GitHub Actions; no npm token lives on
a developer machine. The workflow refuses to republish an existing version and
waits for the tarball to become downloadable before reporting success.

```bash
# bump package.json and CHANGELOG.md first
npm run gate
git commit -am "Release X.Y.Z: ..."
git tag -a vX.Y.Z -m "X.Y.Z: ..."
git push origin main --follow-tags
```

Trusted publishing must be configured once on npmjs.com for this package
(GitHub repository `huaxel/pi-vibe-acp`, workflow `publish.yml`; the npm scope
stays `@juanbenjumea`), or the OIDC token exchange in `publish.yml` fails with a
token-exchange error. The first publish after adding or editing the
configuration also validates it — npm shows the trust as pending until then.
