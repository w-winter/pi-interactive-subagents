import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

type InterruptRun = { id: string; name: string; runDir: string };
const Request = Type.Object({ requestId: Type.String({ pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" }) });
const Acknowledgement = Type.Object({ ...Request.properties, state: Type.Literal("settled") });
const FileError = Type.Object({ code: Type.String() });
// Bound the wait so an unresponsive child produces an explicit error.
const INTERRUPT_CONFIRMATION_TIMEOUT_MS = 30_000;

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if (Value.Check(FileError, error) && error.code === "ENOENT") return null;
    throw error;
  }
}

function readRequest(run: InterruptRun): Static<typeof Request> | null {
  const text = readText(join(run.runDir, "interrupt-request.json"));
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!Value.Check(Request, value)) throw new Error(`Invalid interrupt request for ${run.name}`);
  return value;
}

function acknowledgementPath(run: InterruptRun, request: Static<typeof Request>): string {
  return join(run.runDir, `interrupt-${request.requestId}.json`);
}

function acknowledged(run: InterruptRun, request: Static<typeof Request>): boolean {
  const text = readText(acknowledgementPath(run, request));
  if (text === null) return false;
  const value: unknown = JSON.parse(text);
  if (!Value.Check(Acknowledgement, value) || value.requestId !== request.requestId) {
    throw new Error(`Invalid interrupt acknowledgement for ${run.name}`);
  }
  return true;
}

function publish(path: string, value: Static<typeof Request> | Static<typeof Acknowledgement>): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path);
}

/** Send at most one Escape per pending request. Resolve only after the child handles it and settles. */
export async function interruptSubagent(run: InterruptRun, sendEscape: () => void, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  let request = readRequest(run);
  if (!request || acknowledged(run, request)) {
    request = { requestId: randomUUID() };
    publish(join(run.runDir, "interrupt-request.json"), request);
    sendEscape();
    console.info(`[subagents:interrupt] ${JSON.stringify({ event: "requested", id: run.id, requestId: request.requestId })}`);
  }
  const pending = request;
  const deadline = AbortSignal.timeout(INTERRUPT_CONFIRMATION_TIMEOUT_MS);
  const waiting = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    await new Promise<void>((resolve, reject) => {
      const observer = watch(run.runDir, check);
      const aborted = () => finish(waiting.reason instanceof Error ? waiting.reason : new Error(String(waiting.reason)));
      function finish(error?: Error) {
        observer.close();
        waiting.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve();
      }
      function check() {
        try { if (acknowledged(run, pending)) finish(); }
        catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
      }
      observer.on("error", finish);
      waiting.addEventListener("abort", aborted, { once: true });
      if (waiting.aborted) aborted();
      else check();
    });
  } catch (error) {
    console.warn(`[subagents:interrupt] ${JSON.stringify({ event: "unconfirmed", id: run.id, requestId: pending.requestId })}`);
    if (deadline.aborted && !signal?.aborted) {
      throw new Error(`Subagent "${run.name}" did not confirm interruption within ${INTERRUPT_CONFIRMATION_TIMEOUT_MS / 1000} seconds. Do not send follow-up work until it stops. Inspect its pane or retry subagent_interrupt to wait for the pending request.`);
    }
    throw error;
  }
  console.info(`[subagents:interrupt] ${JSON.stringify({ event: "confirmed", id: run.id, requestId: pending.requestId })}`);
}

/** Acknowledge only managed Escape requests, after Pi's queue cleanup and final settlement. */
export function createInterruptReceiver(run: InterruptRun, ctx: { isIdle(): boolean; abort(): void }) {
  let pending: Static<typeof Request> | null = null;
  function settled(): void {
    if (!pending || !ctx.isIdle()) return;
    publish(acknowledgementPath(run, pending), { ...pending, state: "settled" });
    pending = null;
  }
  return {
    escape(): boolean {
      const request = readRequest(run);
      if (!request || acknowledged(run, request)) return false;
      pending = request;
      // Consume this Escape ourselves so an open dialog cannot prevent the turn's cancellation.
      ctx.abort();
      settled();
      return true;
    },
    settled,
  };
}
