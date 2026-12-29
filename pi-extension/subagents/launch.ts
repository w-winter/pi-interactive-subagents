import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { SessionManager } from "@mariozechner/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { Text } from "@mariozechner/pi-tui";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import {
  AgentDefinitionError,
  discoverAgentDefinitions as discoverActiveAgentDefinitions,
  loadAgentDefaults as loadActiveAgentDefaults,
  type AgentDefaults,
  type ListedAgentDefinition,
  type SubagentSessionMode,
} from "./agent-definitions.ts";
import { buildModelArgs, buildResumeArgs, conversationArgs, readConversationProfile, type ConversationProfile } from "./conversation-profile.ts";
import { buildRunCommand, resolvePiCommand } from "./launch-command.ts";
import type { ParentRunObserver } from "./recovery.ts";
import { cancelUnstarted, decodeRun, type RunRecord } from "./run-records.ts";
import { isMuxAvailable, muxSetupHint, createSurface, writeCommandScript, sendCommand, closeSurface, shellEscape } from "./mux.ts";
import { getNewEntries, seedSubagentSessionFile } from "./session.ts";
import { launchPromptArgs, readLaunchSettings, requireLaunchResources, type LaunchSettings } from "./launch-settings.ts";
import { type SubagentStatusState, createStatusState } from "./status.ts";
import { getSubagentActivityFile, type SubagentActivityState } from "./activity.ts";
import { ParentEntryIds, quoteParentHistory } from "./parent-history.ts";

// URL.pathname leaves an extra slash on Windows: https://github.com/nodejs/node/issues/37845
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

const SubagentParams = Type.Object({
  name: Type.String({ description: "Display name for the subagent" }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  inputFiles: Type.Optional(Type.Array(Type.String({ description: "Absolute path to a file attached in full to the child's initial prompt" }))),
  parentEntryIds: ParentEntryIds,
  agent: Type.Optional(
    Type.String({
      description:
        "Exact canonical name of a definition marked extension: pi-interactive-subagents in .pi/agents/ or the global agent directory. Unavailable names fail before launch. Omit agent for a bare launch.",
    }),
  ),
  systemPrompt: Type.Optional(
    Type.String({ description: "Appended to system prompt (role instructions)" }),
  ),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  thinking: Type.Optional(Type.String({ description: "Override the agent's thinking level. Use persistent only with openai-codex/gpt-6.3-astra." })),
  skills: Type.Optional(
    Type.String({ description: "Comma-separated skills (overrides agent default)" }),
  ),
  tools: Type.Optional(
    Type.String({ description: "Comma-separated initial tools for Pi-backed sessions (overrides agent default)" }),
  ),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
  fork: Type.Optional(
    Type.Boolean({
      description:
        "Force the full-context fork mode for this spawn. The sub-agent inherits the current session conversation, overriding any agent frontmatter session-mode.",
    }),
  ),
  autoExit: Type.Optional(
    Type.Boolean({
      description:
        "Set true to close the child and return its result after the final response, including any automatic retries and queued follow-ups. False leaves it open after replying. Defaults to the selected definition's auto-exit setting, or false if absent. Interrupted turns stay open. Not supported for definitions with cli: claude.",
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description:
        "When true, suppress notifications about missing or restored activity updates from the child. Does not control exit or result delivery. Defaults to the selected definition's interactive setting, otherwise the opposite of autoExit.",
    }),
  ),
  resumeSessionId: Type.Optional(
    Type.String({
      description:
        "Resume a previous Claude Code session by its ID. Loads the conversation history and continues where it left off. The session ID is returned in details of every claude tool call. Use this to retry cancelled runs or ask follow-up questions.",
    }),
  ),
});

/** Tools that are gated by `spawning: false` */
const SPAWNING_TOOLS = new Set([
  "subagent",
  "subagent_interrupt",
  "subagents_list",
  "subagent_resume",
]);

/**
 * Resolve the effective set of denied tool names from agent defaults.
 * `spawning: false` expands to all SPAWNING_TOOLS.
 * `deny-tools` adds individual tool names on top.
 */
function resolveDenyTools(agentDefs: AgentDefaults | null): Set<string> {
  const denied = new Set<string>();
  if (!agentDefs) return denied;

  // spawning: false → deny all spawning tools
  if (agentDefs.spawning === false) {
    for (const t of SPAWNING_TOOLS) denied.add(t);
  }

  // deny-tools: explicit list
  if (agentDefs.denyTools) {
    for (const t of agentDefs.denyTools
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      denied.add(t);
    }
  }

  return denied;
}

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
export function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function discoverAgentDefinitions(): ListedAgentDefinition[] {
  return discoverActiveAgentDefinitions(getAgentConfigDir(), process.cwd());
}

export function logAgentDefinitionError(operation: string, error: AgentDefinitionError): void {
  console.warn("[subagents:agent-definitions]", JSON.stringify({ operation, diagnostic: error.message }));
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
) {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  if (params.fork) return "fork";
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
) {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  } as const;
}

function resolveEffectiveAutoExit(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  return params.autoExit ?? agentDefs?.autoExit ?? false;
}

// Explicit notification settings take precedence over the effective exit policy.
function resolveEffectiveInteractive(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (params.interactive != null) return params.interactive;
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !resolveEffectiveAutoExit(params, agentDefs);
}

export function loadAgentDefaults(agentName: string): ListedAgentDefinition {
  return loadActiveAgentDefaults(agentName, getAgentConfigDir(), process.cwd());
}

// Slow shell hooks such as direnv can delay the prompt long enough to drop the launch command.
function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require a supported terminal multiplexer. ${muxSetupHint()}`,
      },
    ],
    details: { error: "mux not available" },
  };
}

function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagentBase {
  record: RunRecord;
  statusState: SubagentStatusState;
  activity?: SubagentActivityState;
  activityRead?: { ok: boolean; reason?: "missing" | "invalid" | "wrong-id"; error?: string };
}

export type RunningSubagent = RunningSubagentBase & (
  | { control: "current"; surface: string; launchScriptFile: string }
  | { control: "recovered" }
);

export function trackRun<C extends { control: "current"; surface: string; launchScriptFile: string } | { control: "recovered" }>(record: RunRecord, control: C): RunningSubagentBase & C {
  const base: RunningSubagentBase = { record, statusState: createStatusState({
    source: record.launch.kind === "claude" ? "claude" : "pi", startTimeMs: record.startTime,
  }) };
  return { ...control, ...base };
}

const SUBAGENT_CONTROL_TOOLS = ["caller_ping", "subagent_done"] as const;

/** Include completion controls in the child's initial tool selection. */
function buildSubagentToolAllowlist(effectiveTools?: string): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  if (requested.length === 0) return null;

  const allow = new Set(requested);
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
  inputFiles?: string[];
}): string[] {
  const inputFiles = params.inputFiles ?? [];
  for (const path of inputFiles) {
    if (!isAbsolute(path)) throw new Error("Subagent inputFiles must use absolute paths");
  }
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  // Pi merges the first positional message with @files. Keep skill commands in separate messages.
  const needsSeparator = (params.taskDelivery === "artifact" || inputFiles.length > 0) && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    ...inputFiles.map((path) => `@${path}`),
    params.taskArg,
  ];
}

function resolveResumeLaunchBehavior(params: { autoExit?: boolean }) {
  const autoExit = params.autoExit ?? true;
  return { autoExit, interactive: !autoExit };
}

export const launchTestHelpers = {
  getShellReadyDelayMs, loadAgentDefaults, discoverAgentDefinitions, resolveEffectiveSessionMode,
  resolveLaunchBehavior, resolveEffectiveInteractive, buildSubagentToolAllowlist, buildPiPromptArgs,
  resolveDenyTools, resolveResumeLaunchBehavior,
};

function resolveAgentOptions(params: Static<typeof SubagentParams>) {
  const agentDefs = params.agent === undefined ? null : loadAgentDefaults(params.agent);
  const claude = agentDefs?.cli === "claude";
  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveThinking = params.thinking ?? agentDefs?.thinking;
  return {
    agentDefs, claude, effectiveModel, effectiveThinking,
    effectiveTools: params.tools ?? agentDefs?.tools,
    effectiveSkills: params.skills ?? agentDefs?.skills,
    effectiveAutoExit: resolveEffectiveAutoExit(params, agentDefs),
    effectiveInteractive: resolveEffectiveInteractive(params, agentDefs),
    modelArgs: buildModelArgs(effectiveModel, effectiveThinking, claude ? "claude" : agentDefs?.profile),
    launchBehavior: resolveLaunchBehavior(params, agentDefs),
  };
}

function resolveLaunch(params: Static<typeof SubagentParams>, ctx: ExtensionContext) {
  const agent = resolveAgentOptions(params);
  const { agentDefs, claude, effectiveModel, effectiveTools, effectiveSkills, launchBehavior } = agent;
  if (claude && params.autoExit !== undefined) {
    throw new Error("autoExit is only supported for Pi-backed subagents; this definition uses cli: claude");
  }
  if (params.parentEntryIds && (claude || launchBehavior.inheritsConversationContext)) {
    throw new Error("parentEntryIds requires a standalone or lineage-only Pi launch, not a fork or cli: claude.");
  }
  if (agentDefs?.profile === "conversation" && (!effectiveModel || effectiveSkills || effectiveTools ||
      launchBehavior.inheritsConversationContext || claude)) {
    throw new Error("Conversation agents require an explicit model, a fresh Pi session, and no skills or tool overrides");
  }
  buildPiPromptArgs({ taskDelivery: launchBehavior.taskDelivery, taskArg: "", inputFiles: params.inputFiles });
  const parts = claude ? [] : resolvePiCommand().map(shellEscape);
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  // Capture before waiting for a pane. A sibling launch can advance the parent in the meantime.
  const parentEntryId = launchBehavior.seededSessionMode ? ctx.sessionManager.getLeafId() : null;
  const task = handoffMessage(ctx.sessionManager, sessionFile, params.parentEntryIds, params.task);
  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  return { ...agent, sessionFile, targetCwdForSession, localAgentDir, effectiveAgentDir, parentEntryId, task, parts };
}

function handoffMessage(manager: ExtensionContext["sessionManager"], path: string, ids: string[] | undefined, task: string) {
  if (!ids) return task;
  const history = quoteParentHistory(manager.getBranch(), path, ids);
  return task ? history + "\n\nCurrent assignment:\n" + task : history;
}

function writePrompt(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
  return path;
}

function scriptName(name: string, id: string) {
  const slug = name.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return (slug || "subagent") + "-" + id + ".sh";
}

function scriptComment(text: string): string {
  return "# " + text.replace(/\r\n|[\r\n]/g, "\\n");
}

function claudeCommand(params: Static<typeof SubagentParams>, selection: ReturnType<typeof resolveLaunch>, id: string, runDir: string) {
  const { effectiveModel, targetCwdForSession: cwd, agentDefs } = selection;
  const managedContext = JSON.stringify({ cli: "claude", runDir });
  const pluginDir = join(SUBAGENTS_DIR, "plugin");

  const cmdParts: string[] = [];
  cmdParts.push(`PI_SUBAGENT_RUN=${shellEscape(managedContext)}`, `PI_SUBAGENT_ID=${shellEscape(id)}`);
  cmdParts.push("claude");
  cmdParts.push("--dangerously-skip-permissions");

  if (existsSync(pluginDir)) {
    cmdParts.push("--plugin-dir", shellEscape(pluginDir));
  }

  if (effectiveModel) {
    cmdParts.push("--model", shellEscape(effectiveModel));
  }

  const sp = params.systemPrompt ?? agentDefs?.body;
  if (sp) {
    cmdParts.push("--append-system-prompt", shellEscape(sp));
  }

  if (params.resumeSessionId) {
    cmdParts.push("--resume", shellEscape(params.resumeSessionId));
  }

  cmdParts.push(shellEscape(params.task));
  return buildRunCommand({ id, runDir, cwd, execCommand: `exec env ${cmdParts.join(" ")}` });
}

function preparePiRole(params: Static<typeof SubagentParams>, selection: ReturnType<typeof resolveLaunch>, rolePath: string) {
  const { targetCwdForSession: cwd, effectiveAgentDir: agentDir, parentEntryId, task, modelArgs, agentDefs, effectiveModel } = selection;
  const identity = agentDefs?.body ?? params.systemPrompt;
  const mode = agentDefs?.systemPromptMode;
  // Both Pi system prompt flags accept a file path, keeping multiline role text out of the shell command.
  const systemPrompt: LaunchSettings["systemPrompt"] = mode && identity
    ? { mode, path: writePrompt(rolePath, identity) } : { mode: "none" };
  if (agentDefs?.profile === "conversation" && systemPrompt.mode !== "none" && effectiveModel) {
    const conversationProfile: ConversationProfile = {
      systemPromptPath: systemPrompt.path, cwd, agentDir, model: effectiveModel, thinking: selection.effectiveThinking ?? null,
    };
    return { launchSettings: null, conversationProfile, fullTask: task, args: conversationArgs(conversationProfile) };
  }

  const toolAllowlist = buildSubagentToolAllowlist(selection.effectiveTools);
  const launchSettings: LaunchSettings = {
    cwd, agentDir, agent: params.agent ?? null, systemPrompt,
    ...(parentEntryId && { parentEntryId }),
    tools: toolAllowlist ? toolAllowlist.split(",") : null, deniedTools: [...resolveDenyTools(agentDefs)],
  };
  const summaryInstruction =
    "Your FINAL assistant message must provide the deliverable requested by your task, in its requested format.";
  const roleBlock = identity && !mode ? `\n\n${identity}` : "";
  const fullTask = selection.launchBehavior.inheritsConversationContext
    ? task : `${roleBlock}\n\n${task}\n\n${summaryInstruction}`;
  return { launchSettings, conversationProfile: null, fullTask, args: [...modelArgs, ...launchPromptArgs(launchSettings)] };
}

/** Dispatch the child and leave completion tracking to the parent observer. */
async function launchSubagent(
  params: typeof SubagentParams.static,
  ctx: ExtensionContext,
  observer: ParentRunObserver<RunningSubagent>,
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const selection = resolveLaunch(params, ctx);
  const { effectiveAutoExit, effectiveInteractive, effectiveSkills, launchBehavior, parts,
    sessionFile, targetCwdForSession, localAgentDir, effectiveAgentDir } = selection;
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
  const owner = { sessionId, sessionFile: realpathSync(sessionFile) };
  const runDir = join(artifactDir, "subagent-runs", id);
  mkdirSync(dirname(runDir), { recursive: true });
  mkdirSync(runDir, { mode: 0o700 });

  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(realpathSync(sessionDir), `${timestamp}_${uuid}.jsonl`);

  const surface = createSurface(params.name);
  let transferred = false;
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
    observer.requireOpen();

    if (launchBehavior.seededSessionMode) {
      seedSubagentSessionFile({
        mode: launchBehavior.seededSessionMode,
        parentSessionFile: sessionFile,
        childSessionFile: subagentSessionFile,
        childCwd: targetCwdForSession,
      });
    }

    const launchScriptFile = join(artifactDir, "subagent-scripts", scriptName(params.name, id));
    const record = { id, name: params.name, task: params.task, agent: params.agent ?? null, startTime, interactive: effectiveInteractive, owner, runDir };
    const control = { control: "current", surface, launchScriptFile } as const;
    if (selection.claude) {
      const command = claudeCommand(params, selection, id, runDir);
      writeCommandScript(command, {
        scriptPath: launchScriptFile,
        scriptPreamble: [
          scriptComment(`Claude Code subagent launch script for ${params.name}`),
          scriptComment(`Generated: ${new Date().toISOString()}`),
          scriptComment(`Surface: ${surface}`),
        ].join("\n"),
      });
      const running = trackRun(decodeRun({ ...record, launch: { kind: "claude" } }), control);
      transferred = true;
      dispatchRun(running, observer);
      return running;
    }

    const activityFile = getSubagentActivityFile(artifactDir, id);
    mkdirSync(dirname(activityFile), { recursive: true });
    parts.push("--session", shellEscape(subagentSessionFile));

    const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
    parts.push("-e", shellEscape(subagentDonePath));

    const { launchSettings, conversationProfile, fullTask, args } = preparePiRole(params, selection, join(artifactDir, "context", id + "-sysprompt.md"));
    parts.push(...args.map(shellEscape));
    // Build env prefix: resolved launch settings, subagent identity, and config directory.
    const envParts: string[] = [];

    // If the target cwd has its own .pi/agent/, use that as the config root.
    // Otherwise propagate the current/global agent dir.
    if (localAgentDir && existsSync(localAgentDir)) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(localAgentDir)}`);
    } else if (process.env.PI_CODING_AGENT_DIR) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(process.env.PI_CODING_AGENT_DIR)}`);
    }

    envParts.push(`PI_SUBAGENT_RUN=${shellEscape(JSON.stringify({ cli: "pi", runDir, outputAfter: 0 }))}`);
    envParts.push(`PI_SUBAGENT_LAUNCH_SETTINGS=${shellEscape(launchSettings ? JSON.stringify(launchSettings) : "")}`);
    envParts.push(`PI_SUBAGENT_NAME=${shellEscape(params.name)}`);
    envParts.push(`PI_SUBAGENT_AGENT=${shellEscape(params.agent ?? "")}`);
    envParts.push(`PI_SUBAGENT_AUTO_EXIT=${effectiveAutoExit ? "1" : "0"}`);
    envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
    envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
    envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
    envParts.push(`PI_SUBAGENT_SURFACE=${shellEscape(surface)}`);
    envParts.push(`PI_SUBAGENT_CONVERSATION_PROFILE=${shellEscape(conversationProfile ? JSON.stringify(conversationProfile) : "")}`);
    // Orca reports only the parent's completion; a child tab with no pane key posts no status.
    if (process.env.ORCA_TERMINAL_HANDLE) envParts.push("ORCA_PANE_KEY=");
    const envPrefix = envParts.join(" ") + " ";

    const taskArg = launchBehavior.taskDelivery === "direct"
      ? fullTask : "@" + writePrompt(join(artifactDir, "context", id + ".md"), fullTask);
    for (const promptArg of buildPiPromptArgs({
      effectiveSkills,
      taskDelivery: launchBehavior.taskDelivery,
      taskArg,
      inputFiles: params.inputFiles,
    })) {
      parts.push(shellEscape(promptArg));
    }

    const piCommand = `exec env ${envPrefix}${parts.join(" ")}`;
    const { command, stderrFile } = buildPiLaunchCommand(piCommand, artifactDir, id, runDir, targetCwdForSession);
    writeCommandScript(command, {
      scriptPath: launchScriptFile,
      scriptPreamble: [
        scriptComment(`Subagent launch script for ${params.name}`),
        scriptComment(`Generated: ${new Date().toISOString()}`),
        scriptComment(`Session: ${subagentSessionFile}`),
        scriptComment(`Surface: ${surface}`),
      ].join("\n"),
    });

    const running = trackRun(decodeRun({ ...record, launch: {
      kind: "pi-fresh", sessionFile: subagentSessionFile, activityFile, stderrFile, autoExit: effectiveAutoExit,
    } }), control);
    transferred = true;
    dispatchRun(running, observer);
    return running;
  } catch (error) {
    if (!transferred) closeSurface(surface);
    throw error;
  }
}

function buildPiLaunchCommand(piCommand: string, artifactDir: string, id: string, runDir: string, cwd: string) {
  const stderrFile = join(artifactDir, "subagent-stderr", `${id}.log`);
  mkdirSync(dirname(stderrFile), { recursive: true });
  writeFileSync(stderrFile, "", { mode: 0o600, flag: "wx" });
  // Keep stdout on the TTY; stderr must survive terminal closure even on a fatal exit.
  return { stderrFile, command: buildRunCommand({ id, runDir, cwd, execCommand: `${piCommand} 2>>${shellEscape(stderrFile)}` }) };
}

function dispatchRun(running: RunningSubagent & { control: "current" }, observer: ParentRunObserver<RunningSubagent>): void {
  try { observer.recordLaunch(running.record); }
  catch (error) { closeSurface(running.surface); throw error; }
  try { sendCommand(running.surface, `bash ${shellEscape(running.launchScriptFile)}`); }
  catch (error) {
    const claim = cancelUnstarted(running.record, "dispatch_failed");
    if (claim.kind === "not_started") { closeSurface(running.surface); throw error; }
    console.warn(`[subagents:launch] ${JSON.stringify({ id: running.record.id, event: "confirmation_incomplete" })}`);
  }
  observer.trackCurrent(running);
}

function prepareResume(sessionPath: string, cwd: string) {
  // Record entry count before resuming so we can extract new messages
  const entriesBefore = getNewEntries(sessionPath, 0);
  const entryCountBefore = entriesBefore.length;
  const conversationProfile = readConversationProfile(entriesBefore);
  const resumeSession = SessionManager.open(sessionPath);
  const launchSettings = readLaunchSettings(resumeSession.getBranch(), resumeSession.getSessionId());
  if (launchSettings) requireLaunchResources(launchSettings);
  if (conversationProfile && !existsSync(conversationProfile.systemPromptPath)) {
    throw new Error(`Conversation system prompt is missing: ${conversationProfile.systemPromptPath}`);
  }

  const parts = [...resolvePiCommand().map(shellEscape), "--session", shellEscape(sessionPath)];
  // Load subagent-done extension so the agent can self-terminate if needed
  const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));
  parts.push(...buildResumeArgs(sessionPath, conversationProfile).map(shellEscape));
  if (launchSettings) parts.push(...launchPromptArgs(launchSettings).map(shellEscape));
  const config = conversationProfile ?? launchSettings;
  const agentDir = config?.agentDir ?? process.env.PI_CODING_AGENT_DIR;
  const agent = launchSettings?.agent ?? null;
  const env = [
    `PI_SUBAGENT_LAUNCH_SETTINGS=${shellEscape(launchSettings ? JSON.stringify(launchSettings) : "")}`,
    `PI_SUBAGENT_CONVERSATION_PROFILE=${shellEscape(conversationProfile ? JSON.stringify(conversationProfile) : "")}`,
    `PI_SUBAGENT_AGENT=${shellEscape(agent ?? "")}`,
  ];
  if (agentDir) env.push(`PI_CODING_AGENT_DIR=${shellEscape(agentDir)}`);
  return { entryCountBefore, agent, parts, env, resumeCwd: config?.cwd ?? cwd };
}

const Started = Type.Object({ status: Type.Literal("started"), name: Type.String() });

export function registerLaunchTools(pi: ExtensionAPI, options: {
  observer: ParentRunObserver<RunningSubagent>;
  pendingResumes: Set<string>;
  ready: () => Promise<void>;
  onStarted: () => void;
}) {
  const { observer, pendingResumes, ready, onStarted } = options;

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Delegate a task to a child agent in a separate terminal pane. Returns immediately with a launch acknowledgement; the result arrives later in this conversation and starts a new turn. " +
      "Set autoExit: true to close the child and return its result after its final response. " +
      "With automatic exit disabled, a reply leaves the session open; the child must call subagent_done or the user must close it to return a result. " +
      "After launching, end your turn or do independent work. Do not poll for completion or assume a result before it arrives.",
    promptSnippet:
      "Delegate a task to a child agent in a separate terminal pane. Returns immediately with a launch acknowledgement; the result arrives later in this conversation and starts a new turn. " +
      "Set autoExit: true to close the child and return its result after its final response. " +
      "With automatic exit disabled, a reply leaves the session open; the child must call subagent_done or the user must close it to return a result. " +
      "After launching, end your turn or do independent work. Do not poll for completion or assume a result before it arrives.",
    parameters: SubagentParams,

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      // Prevent self-spawning (e.g. planner spawning another planner)
      const currentAgent = process.env.PI_SUBAGENT_AGENT;
      if (params.agent && currentAgent && params.agent === currentAgent) {
        return {
          content: [
            {
              type: "text",
              text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
            },
          ],
          details: { error: "self-spawn blocked" },
        };
      }

      // Validate prerequisites
      if (!isMuxAvailable()) {
        return muxUnavailableResult();
      }

      if (!ctx.sessionManager.getSessionFile()) {
        return {
          content: [
            {
              type: "text",
              text: "Error: no session file. Start pi with a persistent session to use subagents.",
            },
          ],
          details: { error: "no session file" },
        };
      }

      // Launch the subagent (creates pane, sends command)
      let running: RunningSubagent;
      try {
        await ready();
        running = await launchSubagent(params, ctx, observer);
      } catch (error) {
        if (error instanceof AgentDefinitionError) logAgentDefinitionError("subagent", error);
        throw error;
      }

      onStarted();

      const completionInstruction = running.record.launch.kind === "pi-fresh"
        ? running.record.launch.autoExit
          ? "Automatic exit is enabled: the child will return its result and close after its final response. "
          : "Automatic exit is disabled: a completed reply leaves the session open. Results are delivered when the child calls subagent_done or the user closes that child session. "
        : "The result will be delivered when the child session completes. ";
      const launchDetails = {
        id: running.record.id,
        name: params.name,
        task: params.task,
        agent: params.agent,
        launchScriptFile: running.control === "current" ? running.launchScriptFile : undefined,
        status: "started",
      };
      const details = running.record.launch.kind === "claude" ? launchDetails : {
        ...launchDetails, sessionFile: running.record.launch.sessionFile, stderrFile: running.record.launch.stderrFile,
      };
      // Return immediately
      return {
        content: [
          {
            type: "text",
            text:
              `Sub-agent "${params.name}" launched and is now running in the background. ` +
              completionInstruction +
              `End your turn or do independent work until the result arrives.`,
          },
        ],
        details: running.record.launch.kind === "pi-fresh"
          ? { ...details, autoExit: running.record.launch.autoExit }
          : details,
      };
    },

    renderCall(args, theme) {
      const name = Value.Check(Type.String(), args.name) && args.name ? args.name : "(unnamed)";
      const task = Value.Check(Type.String(), args.task) ? args.task : "";
      const agent = Value.Check(Type.String(), args.agent) && args.agent ? theme.fg("dim", ` (${args.agent})`) : "";
      const cwdHint = Value.Check(Type.String(), args.cwd) && args.cwd ? theme.fg("dim", ` in ${args.cwd}`) : "";
      let text =
        "▸ " +
        theme.fg("toolTitle", theme.bold(name)) +
        agent +
        cwdHint;

      // Show a one-line task preview. renderCall is called repeatedly as the
      // LLM generates tool arguments, so args.task grows token by token.
      // We keep it compact here — Ctrl+O on renderResult expands the full content.
      if (task) {
        const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
        const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
        if (preview) {
          text += "\n" + theme.fg("toolOutput", preview);
        }
        const totalLines = task.split("\n").length;
        if (totalLines > 1) {
          text += theme.fg("muted", ` (${totalLines} lines)`);
        }
      }

      return new Text(text, 0, 0);
    },

    renderResult(result, _opts, theme, context) {
      if (context.isError) {
        return new Text(result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"), 0, 0);
      }
      if (Value.Check(Started, result.details)) {
        const name = result.details.name;
        return new Text(
          theme.fg("accent", "▸") +
            " " +
            theme.fg("toolTitle", theme.bold(name)) +
            theme.fg("dim", " — started"),
          0,
          0,
        );
      }

      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      return new Text(theme.fg("dim", text), 0, 0);
    },
  });

  pi.registerTool({
    name: "subagent_resume",
    label: "Resume Subagent",
    description:
      "Resume a previous sub-agent session in a new multiplexer pane. " +
      "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
      "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
      "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
      "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
      "Use when a sub-agent was cancelled or needs follow-up work.",
    promptSnippet:
      "Resume a previous sub-agent session in a new multiplexer pane. " +
      "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
      "When the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
      "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT poll for status. All of that is wasted work — the harness handles delivery for you. " +
      "DO NOT fabricate or assume results. After resuming, either end your turn or work on other independent tasks; the harness will wake you when the result is ready. " +
      "Use when a sub-agent was cancelled or needs follow-up work.",
    parameters: Type.Object({
      sessionPath: Type.String({ description: "Path to the session .jsonl file to resume" }),
      name: Type.Optional(
        Type.String({ description: "Display name for the terminal tab. Default: 'Resume'" }),
      ),
      message: Type.Optional(
        Type.String({
          description: "Optional message to send after resuming (e.g. follow-up instructions)",
        }),
      ),
      parentEntryIds: ParentEntryIds,
      autoExit: Type.Optional(
        Type.Boolean({
          description:
            "Whether the resumed session should automatically exit after completing its response. Defaults to true for autonomous follow-up work; set false for interactive resumed sessions.",
        }),
      ),
    }),

    renderCall(args, theme) {
      const name = args.name ?? "Resume";
      const text =
        "▸ " +
        theme.fg("toolTitle", theme.bold(name)) +
        theme.fg("dim", " — resuming session");
      return new Text(text, 0, 0);
    },

    renderResult(result, _opts, theme) {
      if (Value.Check(Started, result.details)) {
        const name = result.details.name;
        return new Text(
          theme.fg("accent", "▸") +
            " " +
            theme.fg("toolTitle", theme.bold(name)) +
            theme.fg("dim", " — resumed"),
          0,
          0,
        );
      }

      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      return new Text(theme.fg("dim", text), 0, 0);
    },

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const name = params.name ?? "Resume";
      const { autoExit, interactive } = resolveResumeLaunchBehavior(params);
      const startTime = Date.now();
      const id = Math.random().toString(16).slice(2, 10);

      if (!isMuxAvailable()) {
        return muxUnavailableResult();
      }

      if (!existsSync(params.sessionPath)) {
        return {
          content: [
            { type: "text", text: `Error: session file not found: ${params.sessionPath}` },
          ],
          details: { error: "session not found" },
        };
      }

      const sessionPath = realpathSync(params.sessionPath);
      if (pendingResumes.has(sessionPath)) {
        console.warn(`[subagents:resume] ${JSON.stringify({ event: "duplicate_rejected", sessionPath })}`);
        return {
          isError: true,
          content: [{ type: "text", text: `Error: session is already running or already being resumed: ${sessionPath}` }],
          details: { error: "session already running", sessionPath },
        };
      }
      pendingResumes.add(sessionPath);
      let surface: string | undefined;
      try {
        await ready();
        const unavailable = observer.resolveResumeAvailability(sessionPath);
        if (unavailable) return { isError: true, content: [{ type: "text", text: unavailable }], details: { error: unavailable, sessionPath } };
        const sessionId = ctx.sessionManager.getSessionId();
        const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
        const parentFile = ctx.sessionManager.getSessionFile();
        if (!parentFile) throw new Error("Subagent requires a persisted parent session");
        const owner = { sessionId, sessionFile: realpathSync(parentFile) };
        const message = handoffMessage(ctx.sessionManager, parentFile, params.parentEntryIds, params.message ?? "");
        const { entryCountBefore, agent, parts, env, resumeCwd } = prepareResume(sessionPath, ctx.cwd);
        surface = createSurface(name);
        await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));

        observer.requireOpen();

        const runDir = join(artifactDir, "subagent-runs", id);
        mkdirSync(dirname(runDir), { recursive: true });
        mkdirSync(runDir, { mode: 0o700 });
        const activityFile = getSubagentActivityFile(artifactDir, id);
        mkdirSync(dirname(activityFile), { recursive: true });

        let resumeMsgFile: string | undefined;
        if (message) {
          resumeMsgFile = writePrompt(join(artifactDir, "subagent-resume", id + ".md"), message);
          parts.push(shellEscape(`@${resumeMsgFile}`));
        }

        env.push(`PI_SUBAGENT_RUN=${shellEscape(JSON.stringify({ cli: "pi", runDir, outputAfter: entryCountBefore }))}`);
        env.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
        env.push(`PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`);
        env.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
        env.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
        env.push(`PI_SUBAGENT_AUTO_EXIT=${autoExit ? "1" : "0"}`);
        const { command, stderrFile } = buildPiLaunchCommand(`exec env ${env.join(" ")} ${parts.join(" ")}`, artifactDir, id, runDir, resumeCwd);
        const launchScriptFile = join(artifactDir, "subagent-scripts", scriptName(name, "resume-" + id));
        writeCommandScript(command, {
          scriptPath: launchScriptFile,
          scriptPreamble: [
            scriptComment(`Subagent resume script for ${name}`),
            scriptComment(`Generated: ${new Date().toISOString()}`),
            scriptComment(`Session: ${sessionPath}`),
            scriptComment(`Surface: ${surface}`),
            ...(resumeMsgFile ? [scriptComment(`Resume message file: ${resumeMsgFile}`)] : []),
          ].join("\n"),
        });

        // Register as a running subagent for widget tracking
        const running = trackRun(decodeRun({
          id, name, task: params.message ?? "resumed session", agent, startTime, interactive, owner, runDir,
          launch: { kind: "pi-resume", sessionFile: sessionPath, activityFile, stderrFile, autoExit, entryCountBefore },
        }), { control: "current", surface, launchScriptFile });
        surface = undefined;
        dispatchRun(running, observer);
        onStarted();

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.` }],
          details: {
            id,
            name,
            sessionPath,
            launchScriptFile,
            stderrFile,
            status: "started",
          },
        };
      } catch (error) {
        if (surface) {
          try { closeSurface(surface); }
          catch (cleanupError) {
            const failure = new AggregateError([error, cleanupError], "Resume startup and terminal cleanup failed", { cause: error });
            console.error("[subagents:resume]", JSON.stringify({ event: "cleanup_failed", surface, message: failure.message }));
            throw failure;
          }
        }
        throw error;
      } finally {
        pendingResumes.delete(sessionPath);
      }
    },
  });
}
