import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createInterruptReceiver, interruptSubagent } from "../pi-extension/subagents/interrupt.ts";

function fixture(t: test.TestContext) {
  const runDir = mkdtempSync(join(tmpdir(), "pis-interrupt-protocol-"));
  t.after(() => execFileSync("trash", [runDir]));
  const run = { id: "child", name: "Worker", runDir };
  let idle = false;
  let aborts = 0;
  const receiver = createInterruptReceiver(run, {
    isIdle: () => idle,
    abort() { aborts++; },
  });
  return { run, receiver, aborts: () => aborts, settle() { idle = true; receiver.settled(); } };
}

test("interrupt success requires processing Escape and settling, including an already-idle child", async (t) => {
  const f = fixture(t);
  let completed = false;
  const pending = interruptSubagent(f.run, () => {}).then(() => { completed = true; });
  f.settle();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, false, "ordinary settlement cannot acknowledge an Escape that has not arrived");
  assert.equal(f.receiver.escape(), true);
  await pending;
  assert.equal(f.aborts(), 1, "even an idle child must process the requested Escape before acknowledging it");
});

test("parent cancellation retains one pending Escape and a retry joins it", async (t) => {
  const f = fixture(t);
  const controller = new AbortController();
  let sends = 0;
  const pending = interruptSubagent(f.run, () => { sends++; }, controller.signal);
  controller.abort();
  await assert.rejects(pending, /abort/i);
  const retry = interruptSubagent(f.run, () => { sends++; });
  assert.equal(f.receiver.escape(), true);
  f.settle();
  await retry;
  assert.equal(sends, 1);
  assert.equal(f.aborts(), 1);
  assert.equal(f.receiver.escape(), false, "ordinary Escape keeps its native handling after acknowledgement");
});

test("a second interrupt needs a new acknowledgement and concurrent waiters share delivery", async (t) => {
  const f = fixture(t);
  let sends = 0;
  const send = () => { sends++; };
  const first = interruptSubagent(f.run, send);
  const same = interruptSubagent(f.run, send);
  assert.equal(f.receiver.escape(), true);
  f.settle();
  await Promise.all([first, same]);
  let completed = false;
  const next = interruptSubagent(f.run, send).then(() => { completed = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  assert.equal(f.receiver.escape(), true);
  await next;
  assert.equal(sends, 2);
});

test("delivery failures and invalid acknowledgements never report interruption success", async (t) => {
  const f = fixture(t);
  await assert.rejects(interruptSubagent(f.run, () => { throw new Error("mux write failed"); }), /mux write failed/);
  const request = JSON.parse(readFileSync(join(f.run.runDir, "interrupt-request.json"), "utf8"));
  writeFileSync(join(f.run.runDir, `interrupt-${request.requestId}.json`), "{}");
  await assert.rejects(interruptSubagent(f.run, () => {}), /Invalid interrupt acknowledgement/);
});

test("cancellation before delivery sends no Escape", async (t) => {
  const f = fixture(t);
  let sent = false;
  await assert.rejects(interruptSubagent(f.run, () => { sent = true; }, AbortSignal.abort()), /abort/i);
  assert.equal(sent, false);
});
