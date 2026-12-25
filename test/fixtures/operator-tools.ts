import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "change_reasoning", label: "Change reasoning", description: "Change effort", parameters: Type.Object({}),
    async execute() { throw new Error("Unexpected tool call"); },
  });
  // Model adapters select tools automatically after the child has loaded its launch settings.
  const activate = () => pi.setActiveTools([...pi.getActiveTools(), "edit", "write", "subagent", "subagent_interrupt", "change_reasoning"]);
  pi.on("session_start", activate);
  pi.on("before_agent_start", (event) => {
    activate();
    event.systemPromptOptions.selectedTools.push("edit", "write");
  });

  pi.registerCommand("audit-enable", {
    description: "Enable tools through the operator's tool-selection API",
    handler: async (args) => {
      const names = args.split(",");
      const available = new Set(pi.getAllTools().map((tool) => tool.name));
      for (const name of names) {
        if (!available.has(name)) throw new Error(`Tool is unavailable: ${name}`);
      }
      pi.setActiveTools([...pi.getActiveTools(), ...names]);
      pi.appendEntry("tools-config", {
        version: 2, overrides: Object.fromEntries(names.map((name) => [name, "enabled"])),
      });
    },
  });
  pi.registerCommand("audit-quit", {
    description: "Close the isolated test session",
    handler: async (_args, ctx) => { ctx.shutdown(); },
  });
  pi.registerCommand("audit-reload", {
    description: "Reload the isolated test session's extensions",
    handler: async (_args, ctx) => { await ctx.reload(); },
  });
}
