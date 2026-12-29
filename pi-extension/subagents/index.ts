import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { keyHint } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { Box, Text, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { join } from "node:path";
import { copyFileSync, mkdirSync } from "node:fs";
import { AgentDefinitionError, type ListedAgentDefinition } from "./agent-definitions.ts";
import {
  discoverAgentDefinitions, getAgentConfigDir, launchTestHelpers, loadAgentDefaults, logAgentDefinitionError,
  registerLaunchTools, trackRun, type RunningSubagent,
} from "./launch.ts";
import { ParentRunObserver } from "./recovery.ts";
import type { RunRecord, RunOutcome } from "./run-records.ts";
import { isTabClosed } from "./orca.ts";
import { isClosed as isRexPaneClosed } from "./rex.ts";
import { interruptSubagent } from "./interrupt.ts";
import { closeSurface, getMuxBackend, sendEscape } from "./mux.ts";
import {
  type StatusSnapshot,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
// Reload replaces observers, while child processes and their tracking survive.
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
}

const ShutdownEvent = Type.Object({ reason: Type.Union([
  Type.Literal("reload"), Type.Literal("quit"), Type.Literal("new"),
  Type.Literal("resume"), Type.Literal("fork"),
]) });

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

const statusConfig = loadStatusConfig();

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "blocked") {
    const detail = snapshot.activityLabel ? ` · ${snapshot.activityLabel}` : "";
    return ` blocked${detail} `;
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

function resolveResultPresentation(
  result: { exitCode: number; elapsed: number; summary: string; sessionFile?: string; errorMessage?: string; exitReason?: RunOutcome["reason"] },
  name: string,
): string {
  const sessionRef = result.sessionFile
    ? `\n\nSession: ${result.sessionFile}\nResume: pi --session ${result.sessionFile}`
    : "";

  if (result.exitReason === "quit") {
    return (
      `Sub-agent "${name}" closed by user (${formatElapsed(result.elapsed)}).\n\n` +
      `${result.summary}${sessionRef}`
    );
  }

  if (result.errorMessage) {
    // Partial output must not be presented as a completed result.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a complete result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_resume.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

const RUNNING_STATE_KEY = Symbol.for("pi-subagents/recovery-state");
interface RunningState {
  agents: Map<string, RunningSubagent>;
  pendingResumes: Set<string>;
  records: Map<string, RunRecord>;
  submitted: Set<string>;
  owner: RunRecord["owner"] | null;
}
// SAFETY: This module exclusively initializes and accesses this process-local symbol.
const runtimeGlobal = globalThis as typeof globalThis & { [RUNNING_STATE_KEY]?: RunningState };
const runningState = runtimeGlobal[RUNNING_STATE_KEY] ??= { agents: new Map(), pendingResumes: new Set(), records: new Map(), submitted: new Set(), owner: null };
/** All currently running subagents, keyed by id. */
const runningSubagents = runningState.agents;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

function renderSubagentWidgetLines(agents: RunningSubagent[], width: number): string[] {
  const count = agents.length;
  const title = "Subagents";
  const info = `${count} running`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of agents) {
    const elapsed = formatElapsedMMSS(agent.record.startTime);
    const agentTag = agent.record.agent ? ` (${agent.record.agent})` : "";
    const left = ` ${elapsed}  ${agent.record.name}${agentTag} `;
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const right = statusConfig.enabled
      ? formatWidgetRightLabel(snapshot)
      : agent.record.launch.kind === "claude"
        ? " running… "
        : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  lines.push(borderBottom(width));
  return lines;
}

function updateWidget() {
  if (!latestCtx?.hasUI) return;

  if (runningSubagents.size === 0) {
    latestCtx.ui.setWidget("subagent-status", undefined);
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    return;
  }

  latestCtx.ui.setWidget(
    "subagent-status",
    (_tui: any, _theme: any) => {
      return {
        invalidate() {},
        render(width: number) {
          return renderSubagentWidgetLines(Array.from(runningSubagents.values()), width);
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.uiPrompt) return activity.uiPrompt.title || activity.uiPrompt.kind;
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.record.launch.kind === "claude") return;

  const activityFile = running.record.launch.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.record.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

function resolveInterruptTarget(params: { id?: string; name?: string }):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedId = params.id?.trim();
  if (requestedId) {
    const running = runningSubagents.get(requestedId);
    return running ? { running } : { error: `No running subagent with id "${requestedId}".` };
  }

  const requestedName = params.name?.trim();
  if (!requestedName) {
    return { error: "Provide a running subagent id or exact display name." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.record.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    return { error: `No running subagent named "${requestedName}".` };
  }

  const candidates = matches.map((running) => `${running.record.name} [${running.record.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

function requestSubagentInterrupt(
  running: Extract<RunningSubagent, { control: "current" }>,
  sendEscapeKey: (surface: string) => void = sendEscape,
): { ok: true } | { error: string } {
  try {
    sendEscapeKey(running.surface);
    return { ok: true };
  } catch (error: any) {
    const backend = getMuxBackend() ?? "unknown";
    return {
      error:
        `Failed to send Escape to subagent "${running.record.name}" via ${backend}: ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

async function handleSubagentInterrupt(
  params: { id?: string; name?: string },
  sendEscapeKey: (surface: string) => void = sendEscape,
  signal?: AbortSignal,
) {
  const resolved = resolveInterruptTarget(params);
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  if (running.control === "recovered") {
    const error = "Use the child's original pane to interrupt it; recovered runs have no terminal controls.";
    return { content: [{ type: "text" as const, text: error }], details: { error }, isError: true };
  }
  if (running.record.launch.kind === "claude") {
    return {
      content: [{
        type: "text" as const,
        text:
          "Turn-only Escape interrupt is currently supported only for Pi-backed subagents. Claude-backed semantics have not been verified yet.",
      }],
      details: { error: "claude interrupt unsupported", id: running.record.id, name: running.record.name },
    };
  }

  const now = Date.now();
  observeRunningSubagent(running, now);

  try {
    await interruptSubagent(running.record, () => {
      const interruption = requestSubagentInterrupt(running, sendEscapeKey);
      if ("error" in interruption) throw new Error(interruption.error);
    }, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text" as const, text: message }],
      details: { error: message, id: running.record.id, name: running.record.name },
      isError: true,
    };
  }

  observeRunningSubagent(running);
  running.statusState = forceStatusAfterInterrupt(running.statusState, Date.now());
  updateWidget();

  return {
    content: [{ type: "text" as const, text: `Subagent "${running.record.name}" has stopped its turn. It is ready for follow-up instructions.` }],
    details: { id: running.record.id, name: running.record.name, status: "interrupted" },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // User-driven children update the widget without waking the parent.
      if (transition && !running.record.interactive) {
        transitionLines.push(formatTransitionLine(running.record.name, snapshot, transition));
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

export const __test__ = {
  borderLine,
  ...launchTestHelpers,
  renderSubagentWidgetLines,
  formatWidgetRightLabel,
  observeRunningSubagent,
  resolveInterruptTarget,
  requestSubagentInterrupt,
  handleSubagentInterrupt,
  resolveResultPresentation,
  runningSubagents,
  formatElapsed,
};

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

// oxlint-disable-next-line complexity, sonarjs/cognitive-complexity -- One formatter covers the captured outcome variants and their history/diagnostic references.
function resultMessage(running: RunningSubagent, outcome: RunOutcome): Parameters<ExtensionAPI["sendMessage"]>[0] {
  const run = running.record;
  const sessionFile = run.launch.kind === "claude" ? undefined : run.launch.sessionFile;
  const sessionRef = sessionFile ? `\n\nSession: ${sessionFile}\nResume: pi --session ${sessionFile}` : "";
  const details = { id: run.id, name: run.name, task: run.task, agent: run.agent ?? undefined,
    parentSessionId: run.owner.sessionId, parentSessionFile: run.owner.sessionFile,
    sessionFile, stderrFile: run.launch.kind === "claude" ? undefined : run.launch.stderrFile ?? undefined,
    exitReason: outcome.reason };
  if (outcome.reason === "ping") return {
    customType: "subagent_ping", display: true,
    content: `Sub-agent "${outcome.name}" needs help:\n\n${outcome.message}${sessionRef}`, details: { ...details, message: outcome.message },
  };
  const output = "output" in outcome ? outcome.output : null;
  let claudeSessionId: string | undefined;
  if (output?.cli === "claude" && output.transcriptPath) {
    try {
      mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
      claudeSessionId = output.transcriptPath.split("/").pop();
      if (claudeSessionId) copyFileSync(output.transcriptPath, join(CLAUDE_SESSIONS_DIR, claudeSessionId));
    } catch (error) { console.warn(`[subagents:recovery] ${JSON.stringify({ id: run.id, event: "transcript_copy_failed", error: error instanceof Error ? error.name : "Error" })}`); }
  }
  if (outcome.reason === "interrupted") return {
    customType: "subagent_result", display: true,
    content: `Sub-agent "${run.name}" was interrupted.\n\n${output?.text ?? "The execution did not finish. Nothing was relaunched."}${sessionRef}`, details: { ...details, claudeSessionId },
  };
  const elapsed = Math.floor((outcome.recordedAt - run.startTime) / 1000);
  const exitCode = outcome.reason === "sentinel" ? outcome.exitCode : outcome.reason === "error" ? 1 : 0;
  const errorMessage = outcome.reason === "error" ? outcome.errorMessage : undefined;
  const summary = output?.text ?? (run.launch.kind === "pi-resume" ? "Resumed session exited without new output" : "Sub-agent exited without output");
  return { customType: "subagent_result", display: true,
    content: resolveResultPresentation({ summary, elapsed, exitCode, exitReason: outcome.reason, errorMessage, sessionFile }, run.name) +
      (exitCode !== 0 && details.stderrFile ? `\n\nStderr: ${details.stderrFile}` : ""),
    details: { ...details, elapsed, exitCode, errorMessage, claudeSessionId },
  };
}

function closeCompletedSurface(surface: string): Error | null {
  try { closeSurface(surface); return null; }
  catch (error) { return error instanceof Error ? error : new Error(String(error)); }
}

export default function subagentsExtension(pi: ExtensionAPI) {
  const observer = new ParentRunObserver(pi, runningState, {
    restore: (record) => trackRun(record, { control: "recovered" }),
    message: resultMessage,
    update(running) { observeRunningSubagent(running); updateWidget(); },
    cleanup(running) {
      if (running.control === "current") {
        const error = closeCompletedSurface(running.surface);
        if (error) console.warn(`[subagents:terminal-lifecycle] ${JSON.stringify({ id: running.record.id, event: "close_failed", error: error.name })}`);
      }
    },
    operatorClosed(running) {
      if (running.control !== "current") return null;
      const backend = getMuxBackend();
      if (backend === "orca") return () => isTabClosed(running.surface);
      if (backend === "rex") return () => isRexPaneClosed(running.surface);
      return null;
    },
  });
  let ready: Promise<void> = Promise.resolve();
  pi.on("session_start", (event, ctx) => {
    latestCtx = ctx;
    const reason = Value.Decode(Type.Object({ reason: Type.String() }), event).reason;
    ready = observer.start(ctx, reason);
    return ready.then(() => {
      if (runningSubagents.size) { startWidgetRefresh(); startStatusRefresh(pi); }
    });
  });
  pi.on("session_shutdown", async (event) => {
    const { reason } = Value.Decode(ShutdownEvent, event);
    if (widgetInterval) { clearInterval(widgetInterval); widgetInterval = null; Reflect.set(globalThis, WIDGET_INTERVAL_KEY, null); }
    if (statusInterval) { clearInterval(statusInterval); statusInterval = null; Reflect.set(globalThis, STATUS_INTERVAL_KEY, null); }
    await observer.detach(reason);
  });

  registerLaunchTools(pi, {
    observer,
    pendingResumes: runningState.pendingResumes,
    ready: () => ready,
    onStarted() {
      startWidgetRefresh();
      startStatusRefresh(pi);
    },
  });

  // ── subagent_interrupt tool ──
    pi.registerTool({
      name: "subagent_interrupt",
      label: "Interrupt Subagent",
      description:
        "Interrupt a running Pi-backed subagent and wait for the child to confirm its turn has stopped. " +
        "After success, follow-up instructions can be sent safely. The child session stays open. " +
        "An unconfirmed interruption returns an error after 30 seconds; cancellation stops waiting, not the pending interrupt.",
      promptSnippet:
        "Interrupt a Pi-backed subagent and wait until its turn stops before sending follow-up instructions.",
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: "Exact running subagent id" })),
        name: Type.Optional(Type.String({ description: "Exact running subagent display name" })),
      }),

      async execute(_toolCallId, params, signal) {
        return handleSubagentInterrupt(params, sendEscape, signal);
      },

      renderCall(args, theme) {
        const target = args.id ? `${args.id}` : args.name ?? "(unknown)";
        return new Text(
          theme.fg("accent", "▸") +
            " " +
            theme.fg("toolTitle", theme.bold(target)) +
            theme.fg("dim", " — interrupt turn"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        if (details?.status === "interrupt_requested") {
          return new Text(
            theme.fg("accent", "▸") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? details.id ?? "subagent")) +
              theme.fg("dim", " — interrupt requested"),
            0,
            0,
          );
        }

        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
    pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List definitions marked extension: pi-interactive-subagents in .pi/agents/ and <agent-dir>/agents/. " +
        "The global agent directory honors PI_CODING_AGENT_DIR (default ~/.pi/agent). " +
        "Project definitions replace global definitions with the same canonical name.",
      promptSnippet:
        "List marked pi-interactive-subagents definitions from project and global agent directories.",
      parameters: Type.Object({}),

      async execute() {
        let list: ListedAgentDefinition[];
        try {
          list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);
        } catch (error) {
          if (error instanceof AgentDefinitionError) logAgentDefinitionError("subagents_list", error);
          throw error;
        }

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: `No subagent definitions found. Add extension: pi-interactive-subagents to definitions in ${join(getAgentConfigDir(), "agents")} or ${join(process.cwd(), ".pi", "agents")}.` }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme, context) {
        if (context.isError) {
          return new Text(result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"), 0, 0);
        }
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    getArgumentCompletions: (argumentPrefix) => {
      const prefix = argumentPrefix.trimStart();
      if (/\s/.test(prefix)) return null;
      try {
        const matches = discoverAgentDefinitions()
          .filter((agent) => agent.name.toLowerCase().startsWith(prefix.toLowerCase()))
          .map((agent) => ({ value: agent.name, label: agent.name, description: agent.description }));
        return matches.length > 0 ? matches : null;
      } catch (error) {
        if (!(error instanceof AgentDefinitionError)) throw error;
        logAgentDefinitionError("subagent-completion", error);
        return null;
      }
    },
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.search(/\s/);
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      try {
        loadAgentDefaults(agentName);
      } catch (error) {
        if (!(error instanceof AgentDefinitionError)) throw error;
        logAgentDefinitionError("subagent-command", error);
        ctx.ui.notify(error.message, "error");
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: ${JSON.stringify(agentName)}, name: ${JSON.stringify(displayName)}, task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const exitReason = details.exitReason;
        const closedByUser = exitReason === "quit";
        const interrupted = exitReason === "interrupted";
        const failed = interrupted || (!closedByUser && (exitCode !== 0 || !!errorMessage));
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const icon = failed
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
        const status = interrupted ? "interrupted" : closedByUser
          ? "closed by user"
          : errorMessage
            ? "failed (provider/agent error)"
            : failed
              ? `failed (exit ${exitCode})`
              : "completed";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";

        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "—")} ${status} ${theme.fg("dim", `(${elapsed})`)}`;
        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove session ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nSession: .+\nResume: .+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" closed by user (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(`Sub-agent "${name}" was interrupted.\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
            contentLines.push(theme.fg("dim", `Resume:  pi --session ${details.sessionFile}`));
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_ping message renderer ──
  pi.registerMessageRenderer("subagent_ping", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— needs help")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.message ?? "");
          if (details.sessionFile) {
            contentLines.push("");
            contentLines.push(theme.fg("dim", `Session: ${details.sessionFile}`));
          }
        } else {
          const preview = (details.message ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

}
// test
