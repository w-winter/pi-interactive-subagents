import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseSessionEntries, RpcClient, SessionManager } from "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { readLaunchSettings } from "../pi-extension/subagents/launch-settings.ts";
import { seedSubagentSessionFile } from "../pi-extension/subagents/session.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const Snapshot = Type.Object({
  declaredTools: Type.Array(Type.String()), registeredTools: Type.Array(Type.String()),
  systemPrompt: Type.String(), agentDir: Type.String(), cwd: Type.String(), pid: Type.Number(),
});

for (const policy of ["allowlist", "denylist", "abrupt"] as const) {
  test(`only operator changes widen the child's tool selection across resume (${policy})`, async (t) => {
    const abrupt = policy === "abrupt";
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pis-resume-tools-")));
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    const session = join(sessions, "child.jsonl");
    const linked = policy === "allowlist";
    if (linked) seedSubagentSessionFile({
      mode: "lineage-only", parentSessionFile: join(sessions, "parent.jsonl"), childSessionFile: session, childCwd: dir,
    });
    const promptPath = join(dir, "role.md");
    writeFileSync(promptPath, "ORIGINAL_ROLE_INSTRUCTIONS");
    const launch = {
      ...(linked && { parentEntryId: "ba5eba11" }),
      cwd: dir, agentDir: dir, agent: "restricted",
      tools: policy === "denylist" ? null : ["read", "caller_ping", "subagent_done"],
      deniedTools: ["subagent", "subagent_resume", "subagent_interrupt", "subagents_list", ...(policy === "denylist" ? ["edit", "write"] : [])],
      systemPrompt: { mode: "append", path: promptPath },
    };
    const options = {
      cliPath: "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      cwd: dir,
      args: [
        "--offline", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates",
        "--session-dir", sessions, "--session", session, "--model", "launch-audit/snapshot", "--thinking", "off",
        "--append-system-prompt", promptPath,
        "-e", join(root, "test/fixtures/launch-audit-provider.ts"),
        "-e", join(root, "pi-extension/subagents/index.ts"),
        "-e", "/Users/ww/dot314/agent/extensions/tools/index.ts",
        "-e", join(root, "pi-extension/subagents/subagent-done.ts"),
        "-e", join(root, "test/fixtures/operator-tools.ts"),
      ],
      env: {
        PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_RUN: JSON.stringify({ cli: "pi", runDir: dir, outputAfter: 0 }), PI_SUBAGENT_SESSION: session, PI_SUBAGENT_AUTO_EXIT: "0",
        PI_SUBAGENT_ID: "operator-tools-test", PI_SUBAGENT_ACTIVITY_FILE: "",
        PI_SUBAGENT_CONVERSATION_PROFILE: "", PI_SUBAGENT_LAUNCH_SETTINGS: JSON.stringify(launch),
      },
    };
    const first = new RpcClient(options);
    let resumed: RpcClient | undefined;
    try {
      await first.start();
      await first.promptAndWait("Report initial tools");
      const initialText = await first.getLastAssistantText();
      assert.ok(initialText);
      const initial = Value.Decode(Snapshot, JSON.parse(initialText));
      if (linked) assert.match(initial.systemPrompt, /atEntryId.*ba5eba11/);
      else assert.doesNotMatch(initial.systemPrompt, /atEntryId/);
      const expected = ["read", "caller_ping", "subagent_done", ...(launch.tools ? [] : ["bash"])];
      assert.deepEqual(initial.declaredTools, expected.toSorted());
      assert.ok(initial.registeredTools.includes("write"));
      assert.ok(initial.registeredTools.includes("subagent"));
      assert.equal(await first.prompt("/audit-enable write,subagent"), "handled");
      if (abrupt) {
        process.kill(initial.pid, "SIGKILL");
      } else {
        assert.equal(await first.prompt("/audit-reload"), "handled");
        await first.promptAndWait("Report tools after reload");
        const reloadedText = await first.getLastAssistantText();
        assert.ok(reloadedText);
        const reloaded = Value.Decode(Snapshot, JSON.parse(reloadedText));
        if (linked) assert.match(reloaded.systemPrompt, /atEntryId.*ba5eba11/);
        assert.deepEqual(reloaded.declaredTools, [...expected, "write", "subagent"].toSorted());
        assert.equal(await first.prompt("/audit-quit"), "handled");
      }
      await first.stop();
      const child = SessionManager.inMemory(dir, undefined, parseSessionEntries(readFileSync(session, "utf8")));
      const saved = readLaunchSettings(child.getBranch(), child.getSessionId());
      assert.ok(saved);
      resumed = new RpcClient({ ...options, env: { ...options.env, PI_SUBAGENT_LAUNCH_SETTINGS: JSON.stringify(saved) } });
      await resumed.start();
      await resumed.promptAndWait("Report resumed tools");
      const restoredText = await resumed.getLastAssistantText();
      assert.ok(restoredText);
      const restored = Value.Decode(Snapshot, JSON.parse(restoredText));
      const artifacts = join(root, "test/artifacts/resume-restrictions");
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, `operator-${policy}-receipt.json`), JSON.stringify({ initial, restored, paidRequests: 0 }, null, 2));
      writeFileSync(join(artifacts, `operator-${policy}-session.jsonl`), readFileSync(session));
      assert.deepEqual(restored.declaredTools, [...expected, "write", "subagent"].toSorted());
      assert.match(restored.systemPrompt, /ORIGINAL_ROLE_INSTRUCTIONS/);
      if (linked) assert.match(restored.systemPrompt, /atEntryId.*ba5eba11/);
      else assert.doesNotMatch(restored.systemPrompt, /atEntryId/);
      t.diagnostic(`Verification artifacts: ${artifacts}`);
    } finally {
      await first.stop();
      await resumed?.stop();
      execFileSync("trash", [dir]);
    }
  });
}

test("sessions opened inside a linked child keep its tool restrictions but not its delegation entry", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pis-inner-session-")));
  const sessions = join(dir, "sessions");
  const session = join(sessions, "child.jsonl");
  seedSubagentSessionFile({
    mode: "lineage-only", parentSessionFile: join(sessions, "parent.jsonl"), childSessionFile: session, childCwd: dir,
  });
  const tools = ["read", "caller_ping", "subagent_done"];
  const child = new RpcClient({
    cliPath: "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", cwd: dir,
    args: [
      "--offline", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates",
      "--session-dir", sessions, "--session", session, "--model", "launch-audit/snapshot", "--thinking", "off",
      "-e", join(root, "test/fixtures/launch-audit-provider.ts"), "-e", join(root, "pi-extension/subagents/subagent-done.ts"),
    ],
    env: {
      PI_CODING_AGENT_DIR: dir, PI_SUBAGENT_RUN: JSON.stringify({ cli: "pi", runDir: dir, outputAfter: 0 }), PI_SUBAGENT_SESSION: session, PI_SUBAGENT_AUTO_EXIT: "0",
      PI_SUBAGENT_ID: "inner-session-test", PI_SUBAGENT_ACTIVITY_FILE: "", PI_SUBAGENT_CONVERSATION_PROFILE: "",
      PI_SUBAGENT_LAUNCH_SETTINGS: JSON.stringify({
        cwd: dir, agentDir: dir, agent: "linked", parentEntryId: "ba5eba11", tools, deniedTools: [], systemPrompt: { mode: "none" },
      }),
    },
  });
  async function inspect() {
    await child.promptAndWait("Report this session");
    const text = await child.getLastAssistantText();
    assert.ok(text);
    const { sessionFile, sessionId } = await child.getState();
    assert.ok(sessionFile);
    const history = SessionManager.inMemory(dir, undefined, parseSessionEntries(readFileSync(sessionFile, "utf8")));
    return { ...Value.Decode(Snapshot, JSON.parse(text)), sessionFile, saved: readLaunchSettings(history.getBranch(), sessionId) };
  }
  try {
    await child.start();
    const original = await inspect();
    assert.match(original.systemPrompt, /atEntryId.*ba5eba11/);
    assert.equal(original.saved?.parentEntryId, "ba5eba11");
    const openings = {
      clone: () => child.clone(), handover: () => child.newSession(session), new: () => child.newSession(),
    };
    for (const [name, open] of Object.entries(openings)) {
      await open();
      const inner = await inspect();
      assert.notEqual(inner.sessionFile, session, name);
      assert.doesNotMatch(inner.systemPrompt, /ba5eba11/, name);
      assert.ok(inner.saved, name);
      assert.equal(inner.saved.parentEntryId, undefined, name);
      assert.deepEqual(inner.declaredTools, tools.toSorted(), name);
    }
  } finally {
    await child.stop();
    execFileSync("trash", [dir]);
  }
});
