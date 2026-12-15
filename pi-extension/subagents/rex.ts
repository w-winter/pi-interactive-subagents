import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

const execFileAsync = promisify(execFile);
/** `rex` exits with this status when a session, window, or block target does not exist. */
const TARGET_NOT_FOUND = 3;
const BlockId = Type.String({ pattern: "^block:" });
const Created = Type.Object({ block_ids: Type.Array(BlockId, { minItems: 1 }) });
const Inspected = Type.Object({ block: Type.Object({ window_id: Type.String({ pattern: "^window:" }) }) });

/** Rex sets `REX_BLOCK` in every terminal it opens; it names the caller's own pane. */
function currentBlock(): string {
  const block = process.env.REX_BLOCK;
  if (!block) throw new Error("REX_BLOCK not set");
  return block;
}

function decode<T extends TSchema>(output: string, schema: T, command: string): Static<T> {
  const value: unknown = JSON.parse(output);
  if (!Value.Check(schema, value)) {
    const issues = [...Value.Errors(schema, value)].map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`${command} returned an unexpected result: ${issues}`);
  }
  return value;
}

/** Capture stderr so `rex` messages land in the thrown error instead of on Pi's screen. */
function rex(args: string[]): string {
  return execFileSync("rex", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tail(text: string, lines: number): string {
  return text.split("\n").slice(-lines).join("\n");
}

/** Open a background tab in the caller's Rex session and return its pane's block ID. */
export function createTab(name: string): string {
  const output = rex(["window", "new", name, "-s", currentBlock(), "-c", process.cwd(), "--focus=false", "--json"]);
  return decode(output, Created, "rex window new").block_ids[0];
}

/** Rename the tab that holds the caller's pane. */
export function renameTab(title: string): void {
  const windowId = decode(rex(["block", "inspect", currentBlock(), "--json"]), Inspected, "rex block inspect").block.window_id;
  // `--` keeps a title such as "--help" from being read as an option.
  rex(["window", "rename", windowId, "--", title]);
}

export function sendCommand(block: string, command: string): void {
  rex(["send", "-b", block, command]);
  rex(["send-key", "-b", block, "enter"]);
}

/** Send Escape without Enter to interrupt the current Pi turn. */
export function sendEscape(block: string): void {
  rex(["send-key", "-b", block, "escape"]);
}

export function readScreen(block: string, lines: number): string {
  return tail(rex(["capture", "-b", block, "--trim"]), lines);
}

export async function readScreenAsync(block: string, lines: number): Promise<string> {
  const { stdout } = await execFileAsync("rex", ["capture", "-b", block, "--trim"], { encoding: "utf8" });
  return tail(stdout, lines);
}

/**
 * True once the pane no longer exists. A subagent runs inside a shell that outlives it, and the
 * extension closes the pane only after the run settles, so a pane gone mid-run was closed by the
 * user. Other failures reject.
 */
export async function isClosed(block: string): Promise<boolean> {
  try {
    await execFileAsync("rex", ["block", "inspect", block, "--json"], { encoding: "utf8" });
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === TARGET_NOT_FOUND) return true;
    throw error;
  }
}

/** Close the pane, leaving sibling splits open; a pane the user already closed needs no further close. */
export function closeTab(block: string): void {
  try {
    rex(["block", "close", block]);
  } catch (error) {
    if (error instanceof Error && "status" in error && error.status === TARGET_NOT_FOUND) return;
    throw error;
  }
}
