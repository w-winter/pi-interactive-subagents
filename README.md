# pi-interactive-subagents

pi-interactive-subagents runs asynchronous [Pi](https://github.com/earendil-works/pi) subagent sessions in terminal multiplexer panes. Calling `subagent` returns immediately so the parent session stays interactive while subagents run in the background.

This is a maintained fork of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which its author no longer develops. It adds Orca and Rex support, conversation profiles, file attachments, recovery of subagent runs after the parent restarts, and reports of child sessions blocked on a dialog, along with bug fixes. Remove the upstream package before installing this one because both register the same tools.

https://github.com/user-attachments/assets/30adb156-cfb4-4c47-84ca-dd4aa80cba9f

## How it works

Each call to `subagent` launches a child session in its own multiplexer pane and returns a launch acknowledgement immediately. A status widget above the input tracks every running child with its current state (`starting`, `active`, `blocked`, `waiting`, `stalled`, or `running`). When a subagent finishes, the extension delivers its result back into the parent session as an asynchronous steer message, which starts a new turn so the parent agent can process it.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  Scout: Auth (scout)        active · bash 7m │
│ 00:45  Scout: DB (scout)                waiting 2m │
╰────────────────────────────────────────────────────╯
```

Calling `subagent` multiple times runs children concurrently, and each delivers its result independently when finished:

```typescript
subagent({ name: "Scout: Auth", agent: "scout", task: "Analyze auth module" });
subagent({ name: "Scout: DB", agent: "scout", task: "Map database schema" });
// Both return immediately; results arrive independently
```

## Requirements

- [Pi 1.1.0 or later](https://github.com/earendil-works/pi)
- One supported multiplexer:
  - [cmux](https://github.com/manaflow-ai/cmux)
  - [tmux](https://github.com/tmux/tmux)
  - [zellij](https://zellij.dev)
  - [WezTerm](https://wezfurlong.org/wezterm/) (terminal emulator with built-in multiplexing)
  - [Rex](https://www.superlogical.com/rex/docs) (terminal with a built-in multiplexer)
  - [Orca](https://github.com/stablyai/orca) (AI orchestrator with built-in terminal multiplexing)

## Install

```bash
pi install git:github.com/w-winter/pi-interactive-subagents
```

Start Pi inside a supported multiplexer:

```bash
cmux pi
# or
tmux new -A -s pi 'pi'
# or
zellij --session pi   # then run: pi
# or
# run pi directly inside WezTerm
# or
# run pi directly inside a Rex terminal
# or
# open a local Orca worktree terminal, then run: pi
```

To force a specific backend, set `PI_SUBAGENT_MUX` to `cmux`, `tmux`, `zellij`, `wezterm`, `rex`, or `orca`.

Pi-backed launches and resumes use the caller's Pi installation. For npm installations, the child runs with the parent's runtime executable and the CLI declared by that package. Standalone Bun builds and Node single-executable applications (SEA) relaunch their executable directly. Start the parent through the installed Pi CLI, since other file-backed entry points are rejected before a pane opens.

[Orca](https://github.com/stablyai/orca) runs CLI coding agents in worktree-scoped terminal tabs and supports split terminal panes. When Pi runs in a local Orca worktree terminal, each subagent opens in a new background terminal tab in the same worktree without taking focus. Register Orca's bundled [`orca` CLI](https://www.onorca.dev/docs/cli/overview) under **Settings**, **General**, **Orca CLI**, and verify that `orca terminal read --help` lists `--screen`. To use another compatible Orca CLI executable, set `ORCA_CLI_COMMAND` to its command name or path.

[Rex](https://www.superlogical.com/rex/docs) runs terminal sessions on a local or remote Rex server. When Pi runs in a Rex terminal, each subagent opens in a new background tab in the same Rex session without taking focus. Rex adds its [`rex` CLI](https://www.superlogical.com/rex/docs/automate/cli) to `PATH` in every terminal it opens and sets `REX_BLOCK` to the terminal's pane, which the extension uses to find the session. Closing a subagent's tab while it runs cancels the subagent.

If slow shell startup causes subagent commands to be dropped before the prompt is ready, raise `PI_SUBAGENT_SHELL_READY_DELAY_MS` from its default of `500`:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500
```

Under cmux and tmux, subagent panes open without stealing keyboard focus. Launch commands target child surfaces by explicit ID so focus and command delivery stay independent. The `interactive` option governs parent status notifications only and leaves terminal focus unchanged.

## Tools and commands

In a parent session, the extension registers four tools and one slash command. Pi-backed subagents can also use `subagent_done` and `caller_ping`. These tools are unavailable with `cli: claude` or `profile: conversation`. Optional `/plan` and `/iterate` workflow prompt templates are in [`examples/prompts/`](examples/prompts/) (see [Optional workflow prompts](#optional-workflow-prompts)).

| Tool | Scope | Description |
| --- | --- | --- |
| `subagent` | parent | Launch a subagent in a multiplexer pane and return immediately |
| `subagent_interrupt` | parent | Interrupt a running Pi-backed subagent's current turn |
| `subagents_list` | parent | List available agent definitions |
| `subagent_resume` | parent | Resume a previous subagent session asynchronously |
| `subagent_done` | subagent | Close the child session and return its last assistant message to the parent |
| `caller_ping` | subagent | Send a help request to the parent and exit so the parent can resume with guidance |

| Command | Description |
| --- | --- |
| `/subagent <agent> [task]` | Launch a named agent directly |

### Example agents

[`examples/agents/`](examples/agents/) contains starting points for your own roles. Copy the ones you want into an active agent directory and edit those copies. From the extension checkout, to install `scout` globally:

```bash
agent_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/agents"
mkdir -p "$agent_dir"
cp -i examples/agents/scout.md "$agent_dir/"
```

For one project, copy the selected files into its `.pi/agents/` directory instead. Definitions are read each time you list, complete, or launch an agent, so installing or editing them takes effect immediately.

| Agent | Model | Role |
| --- | --- | --- |
| `planner` | Opus (medium thinking) | Clarifies requirements, explores approaches, writes plans, and creates todos |
| `scout` | Haiku | Fast codebase reconnaissance mapping files, patterns, and conventions |
| `worker` | Sonnet | Implements tasks from todos, writes code, runs tests, and makes commits |
| `reviewer` | Opus (medium thinking) | Reviews code for bugs, security issues, and correctness |
| `visual-tester` | Sonnet | Visual QA via Chrome CDP for screenshots, responsive checks, and interaction testing |

Configure access to each example's model or edit its `model` field. The planner expects `scout` and optionally `researcher` roles, the `todo` tool, a `write-todos` skill, and an `/answer` command. The worker expects `todo` and a `commit` skill. Supply those resources through your Pi configuration or adapt the copied instructions to your tools. The visual tester needs the `chrome-cdp` skill, its `scripts/cdp.mjs` executable, Chrome with remote debugging enabled, and the target page open in a tab. Run `npm run test:agent-examples` to test installation of the shipped definitions separately from the core suite.

## Subagent lifecycle

A typical run follows five stages, with the parent session remaining interactive throughout:

```
1. Parent calls subagent()         → returns immediately ("started")
2. Subagent runs in mux pane       → widget shows live status
3. User keeps working in parent    → main session stays interactive
4. Subagent finishes               → result arrives as a completion or failure notification
5. Parent processes result         → continues with the returned context
```

Completion messages render with a colored background and expand with `Ctrl+O` to show the full summary and session file path.

### Reopening a parent session

Started children keep running when their parent quits, switches sessions, or reloads. Reopen the original parent session to recover monitoring and results. Answers completed while the parent was closed appear in the conversation without starting a model turn, whereas a child that finishes after monitoring resumes sends its normal completion notification. The extension saves each execution's answer and checks the parent's recorded results before delivering it again.

Use each recovered child's original pane to interrupt or close it. Completed recovered panes can stay open, including idle autonomous Claude sessions. Close an existing Claude session before starting another CLI run with its `resumeSessionId`. A same-process `/reload` retains the existing pane controls.

An accepted launch that has not started can remain pending while its parent stays open. Reopening the parent cancels that pending launch and reports that it never started. Started work continues, while interrupted Pi sessions require an explicit `subagent_resume` request. A running or uncertain Pi execution blocks another resume of that child session, including through a symlink to the same file.

If you remove an unrecorded child notification from Pi's queue, leaving and reopening the parent session or restarting Pi with that session recovers the saved answer. Reloading alone retains the current delivery attempt. Keep one writer per session file. When a CLI exits before saving its answer, the extension captures the eligible text when the parent observes that exit, though another writer can modify that text in the meantime. Monitoring tracks the foreground CLI process. The terminal service determines whether that process survives closure.

Finish active children before updating `pi-interactive-subagents`. After the update, run `/reload` in each parent session before launching new children. Run `npm run test:restart-recovery` for isolated native-process checks using fake providers and terminals. Receipts and transcripts are written under `test/artifacts/restart-recovery/`.

Pi child stderr, including startup warnings and fatal errors, is written to a private file under the parent's session artifacts in `subagent-stderr/`. Launch acknowledgements include `stderrFile`, and failure messages include its path. Stdout stays connected to the interactive terminal. Inspect the stderr file when a child fails, and check it for sensitive content before sharing it.

The task determines the content and format of the final assistant response.

### In-progress status updates

The widget tracks each Pi-backed subagent from a runtime snapshot written by the child and assigns one of six states:

```
╭─ Subagents ───────────────────────────────── 3 running ─╮
│ 01:23  Scout: Auth (scout)            active · write 7m │
│ 00:45  Researcher (researcher)               stalled 4m │
│ 00:12  Scout: DB (scout)                      starting… │
╰─────────────────────────────────────────────────────────╯
```

- `starting`: launched, with no valid child snapshot observed yet.
- `active`: running observed work such as an agent turn, provider request, streaming, or tool execution.
- `blocked`: waiting on an extension dialog in the child's pane, with the widget showing the dialog title or kind.
- `waiting`: finished a turn and intentionally open for more input or another stage.
- `stalled`: no valid current child snapshot has arrived within the watchdog window.
- `running`: fallback state for backends without child snapshots, such as Claude CLI runs.

Each Pi-backed child writes an activity snapshot for the parent widget. A fixed internal watchdog marks a run as `stalled` when valid snapshots never appear, become unreadable, or stop matching the current child. Valid `active`, `blocked`, and `waiting` states remain healthy regardless of duration. Entering `blocked` or `stalled`, or recovering from `stalled`, sends a status notification to the parent for non-interactive children. Other state transitions update the widget silently.

Interactive subagents suppress status notifications so long-running user-driven sessions update the widget without interrupting the parent. The `interactive` tool argument takes precedence over the definition's `interactive` field. When both are omitted, it defaults to the inverse of the effective `autoExit` setting. Pass `interactive: true` to suppress status notifications or `interactive: false` to receive them.

Pi 1.1 also reports `working`, `blocked`, `done`, `error`, and `idle` to terminals and dashboards that support OSC 7501. Set `PI_PROGRAM_STATUS=1` to force those terminal reports or `0` to disable them (see [Pi's terminal setup guide](https://github.com/earendil-works/pi/blob/v1.1.0/packages/coding-agent/docs/terminal-setup.md#program-status)). This extension reads child-written snapshots to update its parent widget, while saved outcomes determine completion and recovery.

#### Configuration

Status display is controlled by `config.json` in the extension directory. Copy `config.json.example` to get started:

```bash
cp config.json.example config.json
```

```json
{
  "status": {
    "enabled": true
  }
}
```

`config.json` is gitignored so local overrides stay out of version control.

## Spawning subagents

```typescript
// After installing the named agent definitions
subagent({ name: "Scout", agent: "scout", task: "Analyze the codebase..." });

// Force a full-context fork for this spawn
subagent({ name: "Iterate", fork: true, task: "Fix the bug where..." });

// Agent defaults can choose a different session-mode via frontmatter
subagent({ name: "Planner", agent: "planner", task: "Work through the design with me" });

// Custom working directory
subagent({ name: "Designer", agent: "game-designer", cwd: "agents/game-designer", task: "..." });
```

### Parameters

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | required | Display name shown in the widget and pane title |
| `task` | string | required | Task prompt for the subagent |
| `inputFiles` | string[] | omitted | Absolute file paths attached to the initial prompt through Pi's `@file` handling |
| `parentEntryIds` | string[] | omitted | [Quote selected messages](#sharing-selected-parent-messages) from the caller's active branch |
| `agent` | string | omitted | Exact canonical name of an installed marked definition. Omit for a bare launch. |
| `fork` | boolean | `false` | Force full-context fork mode for this spawn, overriding any `session-mode` frontmatter |
| `autoExit` | boolean | derived | Pi-backed sessions only. Overrides the definition's `auto-exit` (defaults to `false` for bare launches). Set `true` to exit and deliver the result after Pi settles. |
| `interactive` | boolean | derived | Suppress blocked, stall, and recovery notifications when `true`. Defaults to the definition's `interactive` field, otherwise the inverse of effective `autoExit`. Controls notifications only. |
| `model` | string | omitted | Override the agent's default model |
| `thinking` | string | omitted | Override the agent's default thinking level, including `off`. Use [`persistent`](#persistent-mode-on-codex-astra) with `openai-codex/gpt-6.3-astra`. |
| `systemPrompt` | string | omitted | Append to the system prompt |
| `skills` | string | omitted | Comma-separated skill names |
| `tools` | string | omitted | Comma-separated tool names |
| `cwd` | string | omitted | Working directory for the subagent (see [Role folders](#role-folders)) |

### Sharing selected parent messages

Pass `parentEntryIds` to quote specific messages from the calling session in the child's prompt instead of forking the full conversation. When a decision depends on an earlier exchange, attach both entry IDs:

```typescript
subagent({
  name: "Review",
  task: "Check the staged changes against the approved option.",
  parentEntryIds: ["a1b2c3d4", "e5f6a7b8"],
  autoExit: true,
});
```

Each ID is an entry `id` from the calling [Pi session file](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/session-format.md). `subagent` accepts `parentEntryIds` for `standalone` and `lineage-only` Pi sessions, including conversation profiles, and rejects it on full forks and `cli: claude` launches.

The extension quotes each selected message once in branch order with its role and entry ID, under a header recording the caller's session path and latest entry as `sessionPath` and `atEntryId`. If unselected user messages follow the first quote, the header notes how many were left out.

You can quote user, assistant, tool-result, and custom messages, including pre-compaction entries, using the active branch's latest context edits. Quotes include text and tool calls but omit thinking and images. Skill invocations appear as `/skill:name` with their arguments, while other prompt templates appear as expanded text. If an ID is missing, off-branch, removed by a context edit, or not a message with text, the call fails before a pane opens.

### Automatic completion

For a one-shot Pi child with no named role definition, set `autoExit: true`:

```typescript
subagent({
  name: "Review",
  task: "Review the attached source and return your findings.",
  inputFiles: ["/absolute/path/to/source.md"],
  autoExit: true,
});
```

After Pi settles, the child exits and delivers its final answer automatically, even when the task prohibits tool calls. A cancelled run stays open for another prompt, matching Pi's settlement event. The launch acknowledgement reports the effective exit policy and includes `autoExit` in its details for Pi-backed children. When automatic exit is disabled, a completed reply leaves the session open until `subagent_done` is called or the session closes. Setting `interactive: false` turns on status notifications while leaving exit policy unchanged.

The `autoExit` argument overrides a named definition's `auto-exit` in either direction for Pi-backed models. Definitions that launch the standalone Claude CLI with `cli: claude` rely on their plugin's completion hook and reject the Pi-only `autoExit` argument.

### Launching by command

Use `/subagent <agent> [task]` to launch a named agent. Press Tab after `/subagent ` or a partial name for case-insensitive agent-name completion. Completions show descriptions and apply project-over-global precedence. Agents with `disable-model-invocation: true` remain selectable here. Once you start typing the task, agent-name completion stops.

### Model and thinking selection

Agent definitions supply the initial model and thinking level, and tool arguments override those defaults. Pi resolves the model reference and clamps thinking to the model's supported levels.

The child treats its current selection as authoritative. Conflicting calls to Pi's extension model and thinking setters raise an error and record a `subagent-selection-rejected` entry in the session. Manual changes through `/model`, `/thinking`, and the native cycling shortcuts update that selection, and resuming a child restores its latest recorded selection.

This guard applies to Pi's extension setter API. Extensions still execute inside the Pi process with its operating-system permissions.

Run `npm run test:model-guard` to test the installed Pi at `/opt/homebrew/bin/pi` with a local fake provider. That suite checks startup, model requests, manual changes, reload, and resume, and writes a receipt and session transcript to `test/artifacts/model-guard/`.

The live integration suite uses `PI_TEST_MODEL` for parent sessions and generated child definitions, defaulting to `anthropic/claude-haiku-4-5`. Set it before running `npm run test:integration` to choose another model. The integration tests make real model calls and open terminals, whereas `npm test` uses fake providers and CLI executables.

### Persistent mode on Codex Astra

With the optional [Pi Codex Provider](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/main/pi/extensions/codex-provider) installed, a child can run `openai-codex/gpt-6.3-astra` in [Persistent mode](https://github.com/IgorWarzocha/howaboua-agent-stuff/tree/main/pi/extensions/codex-provider#persistent-mode). Set these fields in its agent definition or pass the same values as the `model` and `thinking` tool arguments:

```yaml
model: openai-codex/gpt-6.3-astra
thinking: persistent
```

The child activates persistent mode before its first request. If activation fails, it reports the error to the parent and exits. Switching away from Astra turns persistent mode off, so finish or stop the turn before switching.

The extension rejects `thinking: persistent` for agents with `profile: conversation` or `cli: claude`. If you restrict the child's tools, include `sleep` so it can wait for long-running work.

## Interrupting a running subagent

Use `subagent_interrupt` to cancel the active turn of a running Pi-backed subagent:

```typescript
subagent_interrupt({ id: "abcd1234" });
// or
subagent_interrupt({ name: "Scout" });
```

`subagent_interrupt` sends Escape to the child pane and waits until the child confirms that its turn has stopped, so any follow-up message sent afterward reaches an idle child. The session stays open with its widget state set to `waiting`. If confirmation does not arrive within 30 seconds, the tool returns an error. Check the child's pane before sending more work, or call the tool again to keep waiting.

After restarting Pi or leaving and reopening the parent session, use the child's original pane to interrupt or close it.

Only Pi-backed subagents support `subagent_interrupt`. Calling it on a Claude-backed run returns an error.

## Requesting help with `caller_ping`

`caller_ping` lets a subagent request help from its parent agent. Calling it exits the child session and sends a notification containing the help message to the parent. The parent can then resume the child session with guidance through `subagent_resume`.

`caller_ping` takes one required parameter:

- `message`: what the subagent needs help with.

`subagent_resume` parameters:

- `sessionPath` (required): path to the child session `.jsonl` file.
- `name` (optional): display name for the resumed pane, defaulting to `Resume`.
- `message` (optional): follow-up prompt to send after resuming.
- `parentEntryIds` (optional): [quote selected messages](#sharing-selected-parent-messages) from the calling session with the caller's current `atEntryId`. Quoted messages arrive as historical evidence, so include `message` when giving new instructions.
- `autoExit` (optional): whether the resumed session exits automatically after its next response. Defaults to `true` for autonomous follow-up work. Pass `false` when resuming for an interactive handoff.

Results come from the session's selected conversation branch. For resumed children, the returned answer must have been added after resume. If the selected branch has no new answer, the parent receives the exit status instead.

For ordinary Pi-backed children, `subagent_resume` restores the working directory, agent configuration directory, role-instructions file, and [tool settings](#tool-access-control) recorded on the selected branch. Keep the original directories and any generated system-prompt file available, because a missing resource causes an error before a pane opens.

Typical flow:

1. The child calls `caller_ping({ message: "Not sure which schema to use" })`.
2. The child session exits, as with `subagent_done`.
3. The parent receives a steer notification: `"Sub-agent Worker needs help: Not sure which schema to use"`.
4. The parent calls `subagent_resume` with the session path and guidance.
5. The child continues from its saved transcript with the parent's reply.

```typescript
// Inside a worker subagent
await caller_ping({
  message: "Found two conflicting migration files; should I use v1 or v2?"
});
// Session exits here. Parent receives the ping, then resumes this session
// with guidance like "Use v2, v1 is deprecated"
```

`caller_ping` is available only inside managed subagent sessions. Calling it from a standalone Pi session returns an error.

## Optional workflow prompts

The Markdown templates in [`examples/prompts/`](examples/prompts/) provide planning and focused-work workflows. Copy the ones you want and edit their instructions and names. From the extension checkout, to install them across projects:

```bash
prompt_dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/prompts"
mkdir -p "$prompt_dir"
cp -i examples/prompts/plan.md examples/prompts/iterate.md "$prompt_dir/"
```

For one project, copy the selected files into that project's `.pi/prompts/` directory instead. Run `/reload` in an active Pi session after installing or editing templates. Project templates load after you trust the project in Pi.

```text
/plan Add a dark mode toggle to the settings page
/iterate Fix the off-by-one error in the pagination logic
```

The planning example uses marked, user-installed `scout`, `planner`, `worker`, and `reviewer` definitions along with the `todo` tool. Install those roles or edit the names to match your definitions. The planner can also use a `researcher` role for external research. It gathers context, creates a plan with the user, then coordinates implementation and review.

The `iterate.md` template sets `fork: true` to give the child the current conversation and leaves it open for user interaction. Its task argument is optional. Close the child or call `subagent_done` when you want to return its results to the parent.

The filename sets the slash command name: copy `iterate.md` as `focus.md` to invoke it with `/focus`. Remove an installed file and run `/reload` to remove that command. You can also write your own `plan.md` or `iterate.md`.

## Custom agents

Place a `.md` file in `.pi/agents/` under the current working directory (project) or `<agent-dir>/agents/` (global), where `<agent-dir>` is `PI_CODING_AGENT_DIR` or `~/.pi/agent` by default. Add the exact scalar frontmatter value `extension: pi-interactive-subagents` to every definition that this extension should load. Valid files with another value or no marker stay outside discovery so other extensions can share those directories under their own rules.

```markdown
---
extension: pi-interactive-subagents
name: my-agent
description: Does something specific
model: anthropic/claude-sonnet-4-6
thinking: minimal
tools: read, bash, edit, write
session-mode: lineage-only
spawning: false
---

# My Agent

You are a specialized agent that does X...
```

The canonical agent name is the frontmatter `name`, or the filename without `.md` when `name` is omitted. Names are nonempty tokens with no whitespace. Invocation matches the exact name including case, while completion matches prefixes case-insensitively. A file named `role.md` with `name: my-agent` is invoked as `my-agent`.

A marked project definition replaces the entire global definition with the same canonical name. Duplicate names within one directory produce an error. To use definitions stored in the extension's `agents/` directory, add the `extension: pi-interactive-subagents` marker and move them into an active agent directory.

Malformed frontmatter, invalid marked fields, and unreadable definitions stop listing, completion, and named launches across both directories. Error messages identify the file to fix, and unavailable names report the searched directories. This includes malformed files belonging to other extensions because their marker cannot be parsed. Fix the file and repeat the operation. Passing an unavailable name, including an empty string, fails before a child is created. Omit `agent` to launch a bare child.

### Frontmatter reference

Use YAML scalar values for the fields below. Null values, arrays, and mappings produce errors in marked definitions. Leave optional fields out to use launch defaults, and quote strings containing YAML punctuation, such as `model: "provider/model # literal"`.

| Field | Type | Description |
| --- | --- | --- |
| `extension` | string | Required exact value: `pi-interactive-subagents` |
| `name` | scalar | Canonical invocation name (defaults to the filename stem) |
| `description` | string | Shown in `subagents_list` output |
| `model` | string | Default model (e.g. `anthropic/claude-sonnet-4-6`) |
| `thinking` | string | Explicit thinking level, including `off`. Passed through `--thinking` so it overrides a model suffix. Use [`persistent`](#persistent-mode-on-codex-astra) with `openai-codex/gpt-6.3-astra`. |
| `system-prompt` | string | `append` adds the definition body to the system prompt. `replace` replaces the default preamble. Context files and appendices are separate resources. |
| `profile` | string | `conversation` runs a fresh, tool-free Pi session with only the supplied role instructions and input |
| `tools` | string | Comma-separated list of allowed tools for Pi-backed sessions. The extension adds `caller_ping` and `subagent_done`. |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | Default child-session mode: `standalone`, `lineage-only`, or `fork` |
| `spawning` | boolean | Set `false` to disable all subagent lifecycle tools |
| `deny-tools` | string | Comma-separated tool names to disable |
| `auto-exit` | boolean | Pi-backed sessions: exit after Pi settles and deliver the result automatically. Overridden by the tool's `autoExit` argument. Interrupted turns stay open. Also sets the derived `interactive` default. |
| `interactive` | boolean | Override whether blocked, stall, and recovery transitions wake the parent session. Defaults to the inverse of `auto-exit`: autonomous agents (`auto-exit: true`) receive status notifications, and agents without `auto-exit` stay quiet. Explicit values take precedence. |
| `cwd` | string | Default working directory (absolute or relative to project root) |
| `disable-model-invocation` | boolean | Hide this agent from model-facing discovery such as `subagents_list`. Remains available by explicit name and in manual `/subagent` completion. |

Discovery resolves precedence before visibility filtering. If a hidden project agent has the same canonical name as a visible global agent, the hidden project agent wins and remains available through manual completion and explicit invocation.

### `session-mode`

`session-mode` selects how a subagent session starts:

- `standalone`: fresh session with no lineage link to the caller (default).
- `lineage-only`: fresh blank child session with `parentSession` linkage and no copied turns from the caller.
- `fork`: linked child session seeded with the caller's prior conversation context.

Use `lineage-only` when you want `parentSession` linkage for session discovery or on-demand parent lookup with a blank initial context. In `lineage-only` and `fork` modes, Pi-backed children other than `profile: conversation` agents receive the parent entry ID at delegation in their system prompt. Reloading or resuming the child preserves that original ID.

With [Session Ask](https://www.npmjs.com/package/pi-session-ask) installed, the child can pass the parent session path from Session Ask's fork hint or `session_lineage` as `sessionPath` and the delegation ID as `atEntryId`. For example, `session_intent({ sessionPath, atEntryId })` reads user messages through delegation even if the parent has since added turns or switched branches. Because `profile: conversation` agents run without tools (see [Conversation profile](#conversation-profile)), supply the context they need in `task`, `inputFiles`, or `parentEntryIds`.

Passing `fork: true` on a `subagent` call overrides `session-mode` to `fork` for that spawn. The optional `iterate.md` template uses this override.

```yaml
---
name: planner
session-mode: lineage-only
---
```

### Conversation profile

Use `profile: conversation` for an agent that answers solely from supplied text without tools. It requires an explicit `model`, a nonempty definition body, and `system-prompt: replace`. Use `standalone` or `lineage-only` for `session-mode`. Conversation forks, skill prompts, tool overrides, and the Claude CLI launch path are rejected.

```yaml
---
name: analyst
model: example/text-model
thinking: off
profile: conversation
system-prompt: replace
session-mode: lineage-only
auto-exit: true
---
Analyze the supplied material and return your complete answer directly.
```

The profile disables tool declarations and discovery of context files, skills, prompt templates, and other extensions, and suppresses `APPEND_SYSTEM.md`. The lifecycle extension still records progress and completion while keeping its tools disabled. Pi retains working-directory metadata, and the definition supplies the role instructions. Models configured through Pi's standard model configuration remain available, while providers that depend on another extension stay unloaded under this profile.

Attach source documents through `inputFiles` because the agent has no file-reading tools. The parent receives the answer through the usual completion result while the full text stays in the session transcript. The caller handles any separate output-file export. Resuming through `subagent_resume` restores the recorded model, thinking level, configuration directory, working directory, and system-prompt file along with the conversation restrictions. Keep that system-prompt file available while the session may be resumed, because a missing file causes an error.

### `auto-exit`

The `auto-exit` definition field controls whether Pi-backed children exit automatically. The tool's `autoExit` argument overrides it. When automatic exit is disabled, children remain open after responding. Write role and completion instructions in the body of your agent definition or the task passed to `subagent`. You can continue chatting in the child's pane, call `subagent_done` to return its results, or close the session manually.

When `auto-exit` is `true`, the child session shuts down automatically once Pi finishes the run, including automatic recovery and queued work. Auto-exit requires a Pi runtime that emits `agent_settled`.

- The session closes on `agent_settled`, after the final response.
- Provider failures and replies truncated by the output-token limit send errors to the parent, while partial responses stay in the session transcript.
- Interrupting a turn leaves the session open for inspection or resumption, and a later completed turn can still auto-exit.

Enable `auto-exit` for autonomous agents such as `scout`, `worker`, and `reviewer` that run to completion. Leave it off for interactive agents such as `planner` and `iterate` where the user drives the session.

```yaml
---
name: scout
auto-exit: true
---
```

### `interactive`

`interactive` controls whether `blocked`, `stalled`, and recovery transitions wake the parent session with a steer message.

By default, the extension uses the definition's explicit `interactive` field, or the inverse of the effective exit policy when omitted. A bare launch defaults to `interactive: true` unless `autoExit: true` is passed. The tool's `interactive` argument overrides both defaults.

Interactive sessions can run for minutes or hours while the user reads and types in the child pane. Keeping them quiet lets the widget track status while only completion and `caller_ping` requests wake the parent. Override the default when you want the opposite behavior:

- Set `interactive: false` on a non-auto-exiting agent when the parent should be alerted to blocked dialogs or stalls.
- Set `interactive: true` on an autonomous agent when you prefer to check on it manually.

```yaml
---
name: planner
# interactive defaults to true because auto-exit is not set
---
```

Or per spawn:

```typescript
subagent({ name: "Scout", agent: "scout", interactive: true, task: "..." });
```

## Tool access control

Pi-backed children use Pi's default tools unless you specify `tools`. For example, `tools: bash, read, grep` limits the child to those tools plus `caller_ping` and `subagent_done`. The `deny-tools` and `spawning` settings take precedence over `tools`. Automatic tool selection, including during a model switch, respects these limits.

If another extension provides a command to enable or disable tools, you can run it in the child session to override the launch settings. The extension saves each change on the current branch and restores it on reload or resume.

Any extension tool named `change_reasoning` is excluded. Use `/thinking` to change the child's reasoning effort.

### `spawning: false`

By default, children can spawn other agents. Set `spawning: false` to disable `subagent`, `subagent_interrupt`, `subagents_list`, and `subagent_resume`:

```yaml
---
name: worker
spawning: false
---
```

### `deny-tools`

List each tool by its registered name. For example, `deny-tools: edit,write` disables Pi's built-in file editors. If an extension provides another editor, add its tool name as well. A child with shell access can still modify files.

```yaml
---
name: focused-agent
deny-tools: subagent
---
```

### Recommended configuration

| Agent | `spawning` | Rationale |
| --- | --- | --- |
| `planner` | *(default)* | Spawns scouts for investigation |
| `worker` | `false` | Implements tasks directly |
| `researcher` | `false` | Runs research tasks directly |
| `reviewer` | `false` | Reviews code directly |
| `scout` | `false` | Gathers context directly |

## Role folders

The `cwd` parameter starts a subagent in a specific directory with its own configuration:

```
project/
├── agents/
│   ├── game-designer/
│   │   └── CLAUDE.md          ← "You are a game designer..."
│   ├── sre/
│   │   ├── CLAUDE.md          ← "You are an SRE specialist..."
│   │   └── .pi/skills/        ← SRE-specific skills
│   └── narrative/
│       └── CLAUDE.md          ← "You are a narrative designer..."
```

```typescript
subagent({ name: "Game Designer", cwd: "agents/game-designer", task: "Design the combat system" });
subagent({ name: "SRE", cwd: "agents/sre", task: "Review deployment pipeline" });
```

Set a default `cwd` in agent frontmatter:

```yaml
---
name: game-designer
cwd: ./agents/game-designer
spawning: false
---
```

## Tools widget

Every subagent session displays a compact tools widget showing available and denied tools. Toggle it with `Ctrl+J`:

```
[scout] — 12 tools · 4 denied  (Ctrl+J)              ← collapsed
[scout] — 12 available  (Ctrl+J to collapse)          ← expanded
  read, bash, edit, write, todo, ...
  denied: subagent, subagents_list, ...
```

## Acknowledgements

The subagent status supervision and turn-only interruption features were inspired by [RepoPrompt](https://repoprompt.com/)'s subagent snapshot polling and run cancellation features.

## License

MIT
