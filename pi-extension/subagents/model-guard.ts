import { AsyncLocalStorage } from "node:async_hooks";
import { ExtensionRunner, SessionManager } from "@mariozechner/pi-coding-agent";
import { getKeybindings, matchesKey } from "@mariozechner/pi-tui";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { readLaunchSettings, settingsForNewSession, type LaunchSettings } from "./launch-settings.ts";

const GUARD_KEY = Symbol.for("pi-subagents/model-guard");
const PromptSelection = Type.Object({
  systemPromptOptions: Type.Object({ selectedTools: Type.Array(Type.String()) }),
});

/** Protect the child's model and effort. Manual tool choices take precedence over launch settings. */
export function installSubagentModelGuard(initialLaunch: LaunchSettings | null): void {
  const originalBindCore = ExtensionRunner.prototype.bindCore;
  if (GUARD_KEY in originalBindCore) return;

  // Pi binds every extension's setters here before startup; native selectors use the session directly.
  function bindCore(this: ExtensionRunner, ...args: Parameters<ExtensionRunner["bindCore"]>): void {
    const [actions, contextActions, providerActions] = args;
    let launch = initialLaunch;
    let overrides = new Map<string, boolean>();
    const inCommand = new AsyncLocalStorage<boolean>();
    let cyclingThinking = false;
    let stopListening: (() => void) | undefined;

    function allowed(name: string): boolean {
      if (!launch) return true;
      const selected = launch.tools === null || launch.tools.includes(name);
      return overrides.get(name) ?? (selected && !launch.deniedTools.includes(name));
    }

    // Deferred tools are callable even when inactive. Apply the selection on every registry refresh.
    const registered = this.getAllRegisteredTools.bind(this);
    this.getAllRegisteredTools = () => registered()
      // The thinking guard rejects this tool's requests. Operators can still use /thinking.
      .filter(({ definition }) => definition.name !== "change_reasoning")
      .map((tool) => allowed(tool.definition.name) ? tool : {
        ...tool, definition: { ...tool.definition, exposure: "hidden" as const },
      });

    function reject(field: "model" | "thinking", selected: string | null, requested: string): never {
      const diagnostic = { field, selected, requested };
      actions.appendEntry("subagent-selection-rejected", diagnostic);
      console.warn(`[subagents:model-guard] ${JSON.stringify(diagnostic)}`);
      throw new Error(
        `Subagent ${field} override rejected: selected ${selected}, requested ${requested}. ` +
        `Use /${field} to change the selection manually.`,
      );
    }

    originalBindCore.call(this, {
      ...actions,
      async setModel(model) {
        const selected = contextActions.getModel();
        if (selected?.provider === model.provider && selected.id === model.id) return true;
        reject("model", selected ? `${selected.provider}/${selected.id}` : null, `${model.provider}/${model.id}`);
      },
      setThinkingLevel(level) {
        if (cyclingThinking) {
          cyclingThinking = false;
          actions.setThinkingLevel(level);
          return;
        }
        const selected = actions.getThinkingLevel();
        if (level !== selected) reject("thinking", selected, level);
      },
      setActiveTools(names) {
        if (!launch || !inCommand.getStore()) {
          actions.setActiveTools(names.filter(allowed));
          return;
        }
        // A toggle on one model must not pin that model's entire tool set on the next one.
        const previous = new Set(actions.getActiveTools());
        const selected = new Set(names);
        for (const name of previous) if (!selected.has(name)) overrides.set(name, false);
        for (const name of selected) if (!previous.has(name)) overrides.set(name, true);
        actions.refreshTools();
        actions.setActiveTools(names);
        actions.appendEntry("subagent-launch", {
          ...launch, sessionId: sessionManager.getSessionId(), toolOverrides: Object.fromEntries(overrides),
        });
      },
    }, contextActions, providerActions);

    const { sessionManager, cwd } = this.createContext();
    if (!(sessionManager instanceof SessionManager)) throw new Error("Subagent model guard requires Pi's native session manager");
    // Commands and model adapters use the same setter. Only a command can widen the selection.
    const getCommand = this.getCommand.bind(this);
    this.getCommand = (name) => {
      const resolved = getCommand(name);
      if (!resolved) return undefined;
      // Automatic activation of sleep must respect the child's tool restrictions.
      return { ...resolved, handler: (args, ctx) => inCommand.run(name !== "persistent", resolved.handler, args, ctx) };
    };

    // Pi also accepts tool changes directly in the prompt options, bypassing setActiveTools.
    const beforeStart = this.emitBeforeAgentStart.bind(this);
    this.emitBeforeAgentStart = async (...args) => {
      const result = await inCommand.exit(beforeStart, ...args);
      Value.Assert(PromptSelection, result);
      const options = result.systemPromptOptions;
      options.selectedTools = options.selectedTools.filter(allowed);
      return result;
    };

    const emit = this.emit.bind(this);
    this.emit = async (event) => {
      if (event.type === "session_start") {
        stopListening = this.createContext().ui.onTerminalInput(data => {
          if (!getKeybindings().matches(data, "app.thinking.cycle") && !matchesKey(data, "shift+alt+tab")) return undefined;
          // Pi delivers this key to the editor synchronously, before any async extension work.
          cyclingThinking = true;
          queueMicrotask(() => { cyclingThinking = false; });
          return undefined;
        });
      }
      if (event.type === "session_shutdown") stopListening?.();
      if (initialLaunch && (event.type === "session_start" || event.type === "session_tree")) {
        const sessionId = sessionManager.getSessionId();
        const saved = readLaunchSettings(sessionManager.getBranch(), sessionId);
        launch = saved ?? settingsForNewSession(initialLaunch, cwd, sessionManager.getSessionFile());
        overrides = new Map(Object.entries(saved?.toolOverrides ?? {}));
        actions.refreshTools();
        const selected = new Set(launch.tools ?? actions.getActiveTools());
        for (const [name, enabled] of overrides) if (enabled) selected.add(name);
        actions.setActiveTools([...selected].filter(allowed));
        if (!saved) actions.appendEntry("subagent-launch", { ...launch, sessionId });
      }
      return emit(event);
    };
    // Record CLI overrides of inherited fork history before any startup handler can run.
    const branch = sessionManager.getBranch();
    const model = contextActions.getModel();
    const previousModel = branch.findLast((entry) => entry.type === "model_change");
    if (model && (previousModel?.provider !== model.provider || previousModel.modelId !== model.id)) {
      sessionManager.appendModelChange(model.provider, model.id);
    }
    const thinking = actions.getThinkingLevel();
    if (branch.findLast((entry) => entry.type === "thinking_level_change")?.thinkingLevel !== thinking) {
      sessionManager.appendThinkingLevelChange(thinking);
    }
  }

  Object.defineProperty(bindCore, GUARD_KEY, { value: true });
  ExtensionRunner.prototype.bindCore = bindCore;
}
