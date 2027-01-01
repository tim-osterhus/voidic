import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { backrooms, createProfile, createSession, jobLimits, openTape, print, run, standalone } from "voidic";

const example = name => readFileSync(new URL(`../examples/${name}.vic`, import.meta.url), "utf8");
const tapeSource = example("tape");
const depthSource = example("depth");
const eventsSource = example("events");
const eventLines = ["length: 1", "count: 1", "length: 2", "count: 1", "length: 3", "count: 2"];

function open(source, quotas) {
  const opened = openTape(source, {}, "", undefined, standalone, quotas);
  assert.ok("tape" in opened, opened.error);
  return opened.tape;
}

test("standalone examples run through the portable compiler and Backrooms refuses each extension", () => {
  for (const [source, error] of [[tapeSource, /E_TARGET/], [depthSource, /E_RECURSION/], [eventsSource, /E_TARGET/]]) {
    assert.match(openTape(source, {}, "", undefined, backrooms).error, error);
    assert.match(createSession({ source }).start().error, error);
    assert.equal(open(source).worst, Infinity);
  }
  assert.deepEqual(run(tapeSource, {}, "", standalone).lines, ["result: 49152", "moves: 31"]);
  assert.deepEqual(run(depthSource, {}, "", standalone).lines, ["triangle: 3240"]);
  const batch = run(eventsSource, {}, "", standalone);
  assert.equal(batch.ok, false);
  assert.match(batch.lines[0], /E_INPUT_REQUIRED/);
});

test("two-stack tape grows, halts naturally and releases its storage", () => {
  const tape = open(tapeSource);
  const initial = tape.stats().liveBytes;
  assert.equal(tape.slice(1).status, "suspended");
  assert.deepEqual(tape.slice(4096).output, ["result: 49152", "moves: 31"]);
  assert.equal(tape.view().status, "done");
  assert.ok(tape.stats().peakBytes >= initial + 2 * 16 * 4);
  assert.equal(tape.stats().liveBytes, initial);
  assert.equal(tape.stats().bufferBytes, 0);

  const refused = open(tapeSource, { memory: initial + 8 });
  const fault = refused.slice(4096);
  assert.equal(fault.status, "fault");
  assert.match(fault.error, /E_MEMORY_LIMIT/);
  assert.deepEqual(fault.events, []);
  assert.deepEqual(fault.locals.find(local => local.name === "right"), { name: "right", value: "List[1]" });
  assert.equal(refused.stats().bufferBytes, 4);

  // All ones carries into a blank at the other end of the tape.
  const carry = tapeSource.replace("REPEAT 14 LIMIT 14", "REPEAT 15 LIMIT 15").replace("  PUSH right 0\n", "");
  assert.deepEqual(open(carry).run().output, ["result: 65536", "moves: 33"]);
});

test("recursive depth exceeds syntax depth and obeys the caller's live frame quota", () => {
  const deep = open(depthSource, { frames: 81 });
  assert.equal(deep.slice(7).status, "suspended");
  assert.deepEqual(deep.run().output, ["triangle: 3240"]);
  assert.equal(deep.stats().peakDepth, 81);
  assert.ok(deep.stats().peakDepth > standalone.limits.depth);
  assert.equal(deep.stats().depth, 0);
  const shallow = open(depthSource, { frames: 80 });
  const fault = shallow.run();
  assert.equal(fault.status, "fault");
  assert.match(fault.error, /E_DEPTH/);
  assert.deepEqual(fault.events, []);
  assert.equal(shallow.stats().depth, 80);
});

test("session slices, drains and restores an independent job without acquiring permissions", () => {
  const options = { source: eventsSource, profile: standalone, jobLimits: { checkpoints: 1, events: 8 } };
  const session = createSession(options);
  options.jobLimits.checkpoints = 0;
  assert.deepEqual(session.view().requestedEffects, []);
  assert.deepEqual(session.view().permissions, []);
  assert.equal(session.run().view.status, "waiting");
  const waiting = session.view().execution.view;
  assert.deepEqual(session.slice(5), waiting);
  assert.throws(() => session.slice(16, [1, 2147483648]), { code: "argument" });
  assert.deepEqual(session.view().execution.view, waiting);

  const paused = session.slice(1, [65, 66, 65]);
  assert.equal(paused.status, "suspended");
  assert.deepEqual(session.drain(), []);
  const restore = session.checkpoint();
  assert.equal(session.stats().checkpoints, 1);
  assert.throws(() => session.checkpoint(), { code: "checkpoint-limit" });

  session.edit("PRINT 0");
  session.setLayout("full");
  assert.equal(session.view().execution.source, eventsSource);
  assert.equal(session.slice(128).status, "waiting");
  assert.deepEqual(session.drain().map(print), eventLines);
  assert.deepEqual(session.drain(), []);

  assert.deepEqual(restore(), paused);
  assert.equal(session.view().draft, "PRINT 0");
  assert.equal(session.slice(128).status, "waiting");
  assert.deepEqual(session.drain().map(print), eventLines);
  restore.release();
  restore.release();
  assert.equal(session.stats().checkpoints, 0);
  assert.equal(session.stats().checkpointBytes, 0);
  assert.throws(restore, { code: "checkpoint-released" });

  const recovery = session.checkpoint();
  const bytes = session.stats().bufferBytes;
  const fault = session.slice(128, [256]);
  assert.equal(fault.status, "fault");
  assert.match(fault.error, /E_BYTE/);
  assert.deepEqual(fault.events, []);
  assert.equal(session.stats().bufferBytes, bytes);
  assert.equal(recovery().status, "waiting");
  recovery.release();
  assert.equal(session.slice(32, [-1]).status, "done");
  assert.equal(session.stats().bufferBytes, 0);
  assert.deepEqual(session.drain(), []);
  assert.deepEqual(session.run().view.output, ["message: 0"]);
  assert.equal(session.stats(), undefined);
  assert.equal(session.slice(1, [65]), undefined);

  // Draft history uses its own limit even when the host disables checkpoint records.
  const noCheckpoints = createSession({ ...options, historyUnits: 16, jobLimits: jobLimits({ history: 0 }) });
  assert.equal(noCheckpoints.run().view.status, "waiting");
  assert.throws(() => noCheckpoints.checkpoint(), { code: "history-limit" });
  noCheckpoints.edit("PRINT 1");
  noCheckpoints.edit("PRINT 2");
  noCheckpoints.undo();
  assert.equal(noCheckpoints.view().draft, "PRINT 1");
});

test("draft history shares its full source charge across undo and redo and drops the farthest states", () => {
  const session = createSession({ source: "PRINT 1", historyUnits: 16 });
  for (const source of ["PRINT 2", "PRINT 3", "PRINT 4"]) session.edit(source);
  assert.deepEqual(session.history(), { units: 16, limit: 16, undo: 2, redo: 0 });
  session.undo();
  session.undo();
  assert.equal(session.view().draft, "PRINT 2");
  assert.equal(session.view().canUndo, false);
  assert.deepEqual(session.history(), { units: 16, limit: 16, undo: 0, redo: 2 });
  session.edit("PRINT 2");
  assert.equal(session.view().canRedo, true);
  session.redo();
  session.edit("PRINT 5");
  assert.equal(session.view().canRedo, false);
  assert.deepEqual(session.history(), { units: 16, limit: 16, undo: 2, redo: 0 });

  const longDraft = "! " + "a".repeat(32) + "\nPRINT 6";
  session.edit(longDraft);
  assert.equal(session.view().draft, longDraft);
  session.undo();
  assert.equal(session.view().draft, "PRINT 5");
  assert.equal(session.view().canRedo, false);
  session.edit(longDraft);
  session.edit("PRINT 7");
  assert.deepEqual(session.history(), { units: 0, limit: 16, undo: 0, redo: 0 });

  const empty = createSession({ source: "", historyUnits: 1 });
  empty.edit("PRINT 0");
  empty.undo();
  assert.equal(empty.view().draft, "");
  assert.equal(empty.view().canRedo, false);
  const disabled = createSession({ historyUnits: 0 });
  disabled.edit("");
  assert.equal(disabled.view().canUndo, false);
  assert.throws(() => createSession({ historyUnits: Infinity }), RangeError);

  const counted = createSession();
  for (let i = 0; i < 66; i++) counted.edit(`PRINT ${i}`);
  assert.equal(counted.history().undo, 64);
  for (let i = 0; i < 64; i++) counted.undo();
  assert.equal(counted.view().draft, "PRINT 1");
  assert.equal(counted.history().redo, 64);

  const atLimit = n => `PRINT ${n} !`.padEnd(standalone.limits.source, " ");
  const large = createSession({ source: atLimit(0), profile: standalone });
  for (let i = 1; i <= 4; i++) large.edit(atLimit(i));
  assert.equal(large.history().units, 3 * (standalone.limits.source + 1));
  for (let i = 0; i < 3; i++) large.undo();
  assert.equal(large.view().draft, atLimit(1));
  assert.deepEqual(large.run().view.output, ["message: 1"]);
});

test("Full warns when a valid source-sized PRINT produces an oversized projection", () => {
  for (const target of ["backrooms", "standalone"]) {
    const draft = "! \u{1F331}\nPRINT 7";
    const sourceLimit = draft.length;
    const profile = createProfile(target, { source: sourceLimit });
    const session = createSession({ source: draft, profile });
    assert.equal(session.view().projectionWarning, undefined);
    session.setLayout("full");
    const full = session.view();
    assert.equal(full.draft, draft);
    assert.equal(full.displayLineOffset, 5);
    assert.equal(full.diagnostic, undefined);
    assert.ok(full.source.length > sourceLimit);
    assert.match(full.projectionWarning, /Full projection exceeds the source limit/);
    assert.match(run(full.source, {}, "", profile).lines[0], /E_INPUT_LIMIT/);
    assert.deepEqual(session.run().view.output, ["message: 7"]);
    session.setLayout("simple");
    assert.equal(session.view().source, draft);
    assert.equal(session.view().projectionWarning, undefined);
    assert.equal(session.view().execution.source, draft);
    session.edit("PRINT 4");
    session.undo();
    assert.equal(session.history().units, "PRINT 4".length + 1);
    assert.equal(session.view().draft, draft);

    const fits = createProfile(target, { source: full.source.length });
    assert.equal(createSession({ source: draft, profile: fits, layout: "full" }).view().projectionWarning, undefined);
  }
});
