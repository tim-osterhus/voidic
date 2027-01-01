import assert from "node:assert/strict";
import { test } from "node:test";
import { backrooms, compile, createProfile, createTape, execute, Meter, standalone } from "voidic";
import { advance, boot, copy } from "voidic/ledger/machine";
import { frameBounds, frameBytes, rank } from "voidic/ledger/program";

const build = (body, { routines = "", output = "Int", limits = {} } = {}) =>
  compile(["UNIT Jobs VERSION 1", "EXPORT main", routines, "ENTRY ROUTINE main()", "EFFECTS LOCAL",
    "YIELDS out: " + output, body, "RETURN", "END ROUTINE", "END UNIT Jobs"].filter(Boolean).join("\n"),
  new Meter(createProfile("standalone", limits)));
const spin = "WHILE true\nEND WHILE";
const countdown = `PURE ROUTINE count(n: Int) -> Int
REQUIRES (>= n 0)
ENSURES (= result n)
IF (= n 0)
  RETURN 0
END IF
REPEAT 1 LIMIT 1
  VAR local: Int[2]
  SET local[0] = 1
  LET result_here = (count (- n 1))
  RETURN (+ result_here local[0])
END REPEAT
RETURN 0
END ROUTINE`;

test("only standalone accepts unrestricted backward edges and never assigns a finite bound", () => {
  for (const op of ["br", "jmp", "repeat"]) for (const dest of [0, 1]) {
    const code = [{ op: "halt", line: 1 }, { op, line: 2, a: dest, b: dest, c: dest }];
    if (op === "repeat") code.push({ op: "next", line: 3, a: 2 });
    assert.throws(() => rank(code, [], [], backrooms), { code: "target", line: 2 });
    assert.equal(rank(code, [], [], standalone), Infinity);
  }
  const p = build("EMIT out (count 5)", { routines: countdown });
  assert.equal(rank(p.code, p.refs, [], standalone, p.routines), Infinity);
  assert.equal(frameBounds(p.code, p.refs, [], standalone, p.routines, p.memory).worst, Infinity);
  const unused = build("EMIT out 1", { routines: countdown });
  assert.equal(unused.dynamic, undefined);
  assert.equal(unused.worst, 2);
  assert.equal(createTape(unused, []).worst, 2);
});

test("finite programs validate host configuration even when no job resources are needed", () => {
  for (const p of [build("EMIT out 7"), compile("PRINT 7")]) {
    for (const launch of [overrides => execute(p, [], overrides), overrides => createTape(p, [], overrides)]) {
      assert.throws(() => launch({ frames: -1 }), RangeError);
      assert.throws(() => launch({ event: 1 }), TypeError);
    }
  }
});

test("single-row slices, statement stops and synchronous operations stay finite on an empty loop", () => {
  const program = build(spin, { limits: { steps: 13 } });
  const tape = createTape(program, []);
  assert.equal(tape.worst, Infinity);
  assert.equal(tape.run([6]).steps, 0);
  assert.equal(tape.run([6]).steps, 3);
  assert.equal(tape.step().steps, 6);
  assert.equal(tape.stepIn().steps, 9);
  for (let i = 1; i <= 40; i++) {
    const pause = tape.slice(1);
    assert.equal(pause.status, "suspended");
    assert.equal(pause.steps, i + 9);
  }
  for (const n of [0, -1, 1.1, 14, Infinity, NaN, "1"]) assert.throws(() => tape.slice(n), RangeError);
  assert.equal(tape.view().steps, 49);
  const restore = tape.checkpoint();
  for (const stopped of [tape.run(), restore().stepOut()]) {
    assert.equal(stopped.status, "fault");
    assert.match(stopped.error, /E_WORK_LIMIT/);
    assert.equal(stopped.steps, 62);
  }
  const result = execute(program, [], { history: 2 });
  assert.equal(result.steps, 13);
  assert.equal(result.fault.code, "work-limit");
  assert.equal(result.trace.length, 2);
  assert.deepEqual(execute(program, [], { history: 0 }).trace, []);
});

test("breakpoints, stepping and restores share one work ceiling until an explicit slice", () => {
  const tape = createTape(build(spin, { limits: { steps: 10 } }), []);
  assert.equal(tape.run([6]).steps, 0);
  assert.equal(tape.run([6]).steps, 3);
  assert.equal(tape.step().steps, 6);
  const restore = tape.checkpoint();
  assert.equal(tape.stepIn().steps, 9);
  assert.throws(() => tape.slice(0), RangeError);
  for (const stopped of [tape.step(), restore().run(), restore().stepOut()]) {
    assert.match(stopped.error, /E_WORK_LIMIT/);
    assert.equal(stopped.steps, 10);
  }
  const renewed = restore();
  assert.equal(renewed.slice(9).steps, 15);
  assert.equal(renewed.step().steps, 18);
  const after = renewed.checkpoint();
  assert.equal(renewed.run().steps, 25);
  assert.deepEqual(after().stepOut(), renewed.view());
  after.release();
  restore.release();
});

test("slice renewal retries one entire growth row and charges only committed work", () => {
  const program = build("BUFFER data: List\nPUSH data 8\nPUSH data 9\nEMIT out (item data 1)", { limits: { steps: 6 } });
  const tape = createTape(program, []);
  assert.equal(tape.slice(6).steps, 3);
  assert.equal(tape.stats().bufferBytes, 4);
  const checkpoint = tape.checkpoint();
  assert.equal(tape.slice(6).steps, 8);
  assert.equal(tape.stats().bufferBytes, 8);
  assert.equal(tape.stats().peakBytes - tape.stats().liveBytes, 4);
  assert.deepEqual(tape.slice(6).output, ["out: 9"]);
  assert.equal(tape.view().steps, 12);
  const replay = checkpoint();
  while (!replay.view().done) replay.slice(1);
  assert.deepEqual(replay.view(), tape.view());
  const tooShort = build("BUFFER data: List\nPUSH data 1", { limits: { steps: 2 } });
  const failed = createTape(tooShort, []);
  assert.match(failed.slice(2).error, /E_WORK_LIMIT/);
  assert.equal(failed.stats().bufferBytes, 0);
});

test("step-over and step-out cannot hang inside an infinite callee", () => {
  const routines = "PURE ROUTINE forever(n: Int) -> Int\n" + spin + "\nRETURN n\nEND ROUTINE";
  const p = build("EMIT out (forever 1)", { routines, limits: { steps: 23 } });
  const tape = createTape(p, []);
  const over = tape.checkpoint()().step();
  assert.equal(over.steps, 23);
  assert.match(over.error, /E_WORK_LIMIT/);
  const inside = tape.stepIn();
  assert.equal(inside.stack.length, 2);
  const out = tape.stepOut();
  assert.equal(out.steps, 23);
  assert.match(out.error, /E_WORK_LIMIT/);
  assert.deepEqual(out.events, []);
});

test("waiting does no work, host events commit as a bounded copy and outputs can be drained", () => {
  const p = build("VAR x: Int\nWHILE true\nRECEIVE x\nEMIT out x\nEND WHILE", { limits: { steps: 32 } });
  const tape = createTape(p, [], { events: 2 });
  const wait = tape.run();
  assert.equal(wait.status, "waiting");
  assert.equal(execute(p, []).fault.code, "input-required");
  for (const pause of [tape.slice(5), tape.stepIn(), tape.run(), tape.stepOut()]) assert.deepEqual(pause, wait);
  for (const x of [-2147483649, 2147483648, 1.1, true, NaN, "1", undefined]) {
    assert.throws(() => tape.slice(1, [99, x]), { code: "argument" });
    assert.equal(tape.stats().inputs, 0);
  }
  assert.throws(() => tape.slice(1, [1, 2, 3]), { code: "event-limit" });
  assert.throws(() => tape.slice(1, {}), TypeError);
  const data = [-2147483648, 2147483647];
  data[Symbol.iterator] = function* () { yield 123; };
  tape.slice(1, data);
  data.fill(0);
  assert.equal(tape.stats().inputs, 1);
  const restore = tape.checkpoint();
  const paused = tape.slice(32);
  assert.equal(paused.status, "waiting");
  assert.deepEqual(paused.output, ["out: -2147483648", "out: 2147483647"]);
  paused.events[0].value = 0;
  assert.throws(() => tape.slice(1, [5]), { code: "event-limit" });
  const output = tape.drain();
  assert.deepEqual(tape.drain(), []);
  assert.deepEqual(output, restore().run().events);
  assert.equal(tape.stats().outputs, 0);
  for (let i = 0; i < 100; i++) {
    assert.equal(tape.slice(12, [i]).status, "waiting");
    assert.deepEqual(tape.drain(), [{ tag: "out", value: i }]);
  }
});

test("a long slice yields for draining without dropping any of 600 accepted inputs", () => {
  const p = build("VAR x: Int\nWHILE true\nRECEIVE x\nEMIT out x\nEMIT out (* x 2)\nEND WHILE");
  const tape = createTape(p, []);
  const inputs = Array.from({ length: 600 }, (_, i) => i + 1);
  const paused = tape.slice(20000, inputs);
  assert.equal(paused.status, "suspended");
  assert.equal(tape.stats().inputs, 175);
  assert.equal(tape.stats().outputs, 849);
  assert.deepEqual(tape.slice(1), paused);
  const first = tape.drain();
  assert.equal(tape.slice(20000).status, "waiting");
  assert.deepEqual([...first, ...tape.drain()].map(e => e.value), inputs.flatMap(x => [x, x * 2]));
  assert.equal(tape.stats().inputs, 0);
  const small = createTape(p, []);
  small.slice(2000, inputs);
  while (small.view().status === "suspended") {
    small.drain();
    small.slice(2000);
  }
  assert.equal(tape.view().steps, small.view().steps);
});

test("a generator can emit 5000 values across slices while batch and debugger stop at the output limit", () => {
  const p = build("VAR x: Int\nWHILE (< x 5000)\nEMIT out x\nSET x = (+ x 1)\nEND WHILE");
  for (const size of [1024, 10000]) {
    const tape = createTape(p, []);
    let emitted = 0;
    for (let i = 0; i < 50; i++) {
      const view = tape.slice(size);
      assert.equal(view.error, undefined);
      for (const e of tape.drain()) assert.equal(e.value, emitted++);
      if (view.done) break;
    }
    assert.equal(tape.view().status, "done");
    assert.equal(emitted, 5000);
  }
  assert.equal(execute(p, []).fault.code, "output-limit");
  assert.match(createTape(p, []).run().error, /E_OUTPUT_LIMIT/);
  assert.match(createTape(p, [], { events: 0 }).slice(100).error, /E_EVENT_LIMIT/);
});

test("a full input batch is safe only at RECEIVE, and failed admission preserves the cursor", () => {
  const p = build("VAR x: Int\nRECEIVE x\nEMIT out x\nRECEIVE x\nEMIT out x");
  const tape = createTape(p, [], { events: 2 });
  const ready = tape.slice(1, [1]);
  const before = tape.stats();
  assert.throws(() => tape.slice(1, [2, 3]), { code: "event-limit", line: ready.line });
  assert.throws(() => tape.slice(1, [NaN]), { code: "argument", line: ready.line });
  assert.deepEqual(tape.stats(), before);
  assert.deepEqual(tape.view(), ready);
  assert.deepEqual(tape.slice(10, [2]).output, ["out: 1", "out: 2"]);
  assert.deepEqual(createTape(p, [], { events: 2 }).slice(10, [1, 2]), tape.view());
});

test("a blocked text output retains its open builder, including first-row retries and checkpoints", () => {
  const p = build('BUFFER d: List\nEMIT out "A"\nEMIT out "B"', { output: "Bytes", limits: { output: 1 } });
  const tape = createTape(p, []);
  const paused = tape.slice(20);
  assert.equal(paused.status, "suspended");
  assert.deepEqual(paused.output, ["out: A"]);
  assert.deepEqual(tape.slice(1), paused);
  const restore = tape.checkpoint();
  for (const job of [tape, restore()]) {
    assert.deepEqual(job.drain(), paused.events);
    assert.deepEqual(job.slice(1).output, ["out: B"]);
    assert.equal(job.stats().liveBytes, 0);
    assert.equal(job.slice(1).status, "done");
    assert.deepEqual(job.drain(), [{ tag: "out", value: [66] }]);
  }
  restore.release();
});

test("counted debugger commands give the same cursor as repeated commands, including nested returns", () => {
  const p = build("EMIT out (count 4)", { routines: countdown });
  const tape = createTape(p, []);
  const initial = tape.view();
  for (const op of ["step", "stepIn", "stepOut"]) {
    for (const n of [NaN, Infinity, -1, 0.25, "1", Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => tape[op](n), RangeError);
    }
    assert.deepEqual(tape[op](0), initial);
  }
  assert.deepEqual(tape.run([initial.line]), initial);
  while (tape.stats().depth < 4) assert.equal(tape.stepIn().done, false);
  const restore = tape.checkpoint();
  for (const op of ["step", "stepIn", "stepOut"]) {
    const single = restore(), many = restore();
    for (let i = 0; i < 3; i++) single[op]();
    assert.deepEqual(many[op](3), single.view());
    assert.deepEqual(many.run(), single.run());
  }
  restore.release();
  const receive = createTape(build("VAR x: Int\nEMIT out 1\nRECEIVE x"), []);
  assert.equal(receive.step(Number.MAX_SAFE_INTEGER).status, "waiting");
});

test("large counted steps materialize queued text only at the final work stop", () => {
  const p = build('REPEAT 256 LIMIT 256\nEMIT out "' + "a".repeat(256) + '"\nEND REPEAT\n' + spin, { output: "Bytes" });
  const result = createTape(p, []).step(Number.MAX_SAFE_INTEGER);
  assert.match(result.error, /E_WORK_LIMIT/);
  assert.equal(result.steps, standalone.limits.steps);
  assert.equal(result.events.length, 256);
  assert.ok(result.events.every(event => event.value.length === 256));
});

test("checkpoints charge bytes, records and count before copying, release once and isolate pending outputs", () => {
  const p = build('BUFFER list: List\nPUSH list 7\nEMIT out "hello"\nRELEASE list', { output: "Bytes" });
  const tape = createTape(p, [], { checkpoints: 1 });
  const held = tape.run([9]);
  assert.equal(held.status, "suspended");
  const snapshot = tape.checkpoint();
  const charge = tape.stats().checkpointBytes;
  assert.equal(tape.stats().history, 2);
  assert.equal(tape.stats().checkpoints, 1);
  assert.throws(() => tape.checkpoint(), { code: "checkpoint-limit" });
  assert.throws(() => snapshot().checkpoint(), { code: "checkpoint-limit" });
  tape.drain()[0].value.fill(0);
  tape.run();
  assert.equal(tape.stats().bufferBytes, 0);
  const branch = snapshot();
  assert.deepEqual(branch.view(), held);
  assert.equal(branch.stats().bufferBytes, 4);
  assert.equal(snapshot().run().output[0], "out: hello");
  snapshot.release();
  snapshot.release();
  assert.equal(tape.stats().checkpointBytes, 0);
  assert.equal(tape.stats().history, 0);
  assert.equal(tape.stats().checkpoints, 0);
  assert.throws(snapshot, { code: "checkpoint-released" });
  assert.equal(branch.run().output[0], "out: hello");
  tape.checkpoint().release();
  for (const [limits, code] of [[{ history: 1 }, "history-limit"], [{ checkpoints: 0 }, "checkpoint-limit"],
    [{ checkpointBytes: charge - 1 }, "checkpoint-limit"], [{ checkpointBytes: charge }, undefined]]) {
    const other = createTape(p, [], limits);
    assert.deepEqual(other.run([9]), held);
    if (code) assert.throws(() => other.checkpoint(), { code });
    else other.checkpoint().release();
    assert.equal(other.stats().checkpoints, 0);
    assert.deepEqual(other.view(), held);
  }
});

test("a saved waiting job recovers from a later fault and replays with different inputs", () => {
  const program = build("VAR n: Int\nBUFFER word: Text\nPUSH word 65\nRECEIVE n\nPUSH word n\nEMIT out (item word 1)");
  const tape = createTape(program, []);
  const held = tape.run();
  assert.equal(held.status, "waiting");
  const restore = tape.checkpoint();
  assert.match(tape.slice(16, [256]).error, /E_BYTE/);
  assert.equal(tape.stats().bufferBytes, 1);
  assert.deepEqual(restore().view(), held);
  const branch = restore();
  assert.deepEqual(branch.slice(16, [66]).output, ["out: 66"]);
  assert.throws(() => branch.slice(1, [1]), { code: "job-ended" });
  assert.equal(branch.stats().bufferBytes, 2);
  assert.deepEqual(restore().slice(16, [0]).output, ["out: 0"]);
  restore.release();
});

test("deep recursion with live cells, loops and a pending text resumes beyond syntax depth", () => {
  const p = build('EMIT out (join "n=" (text (count 45)))', { routines: countdown, output: "Bytes" });
  const tape = createTape(p, []);
  const entry = tape.stats();
  while (tape.stats().depth < 40) assert.equal(tape.slice(8).status, "suspended");
  const view = tape.view();
  const restore = tape.checkpoint();
  assert.equal(view.stack.length, tape.stats().depth + 1);
  assert.ok(view.stack.slice(1).every(site => site.name === "count"));
  assert.deepEqual(restore().view(), view);
  const end = tape.run();
  assert.deepEqual(end.output, ["out: n=45"]);
  assert.deepEqual(restore().run(), end);
  assert.equal(execute(p, []).steps, end.steps);
  const stats = tape.stats();
  assert.equal(stats.peakDepth, 46);
  assert.equal(stats.liveBytes, entry.liveBytes);
  assert.equal(stats.metadata, entry.metadata);
  const peak = entry.liveBytes + standalone.limits.text + 4 + 46 * frameBytes(p.routines[0]) + 45 * 4;
  assert.equal(stats.peakBytes, peak);
  assert.deepEqual(createTape(p, [], { memory: peak, frames: 46 }).run(), end);
  for (const [limits, code] of [[{ memory: peak - 1 }, "memory-limit"], [{ frames: 45 }, "depth"],
    [{ metadata: entry.metadata + 91 }, "metadata-limit"]]) {
    const limited = createTape(p, [], limits);
    const fault = limited.step();
    assert.equal(fault.status, "fault");
    assert.equal(fault.stack.length, 46);
    assert.equal(limited.stats().depth, 45);
    const batch = execute(p, [], limits);
    assert.equal(batch.fault.code, code);
    assert.deepEqual(batch.stack, fault.stack);
    assert.deepEqual(limited.checkpoint()().view(), fault);
  }
});

test("dynamic entry and descriptors are admitted before execution", () => {
  const p = build("VAR values: Int[5]\nBUFFER items: Map\nINSERT items 1 9\nEMIT out (item items 1)");
  const { liveBytes, metadata } = createTape(p, []).stats();
  for (const [limits, code] of [[{ memory: liveBytes - 1 }, "memory-limit"], [{ metadata: metadata - 1 }, "metadata-limit"]]) {
    assert.throws(() => createTape(p, [], limits), { code });
    const result = execute(p, [], limits);
    assert.equal(result.steps, 0);
    assert.equal(result.fault.code, code);
  }
  const exact = createTape(p, [], { memory: liveBytes + 8, metadata });
  assert.deepEqual(exact.run().output, ["out: 9"]);
  assert.equal(exact.stats().peakBytes, liveBytes + 8);
  const bounded = createTape(p, [], { memory: liveBytes + 7 });
  assert.match(bounded.run().error, /E_MEMORY_LIMIT/);
  assert.equal(bounded.stats().liveBytes, liveBytes);
  const tiny = build("BUFFER d: List\nPUSH d 3", { limits: { memory: 3 } });
  assert.equal(execute(tiny, [], { memory: 9000 }).fault.code, "memory-limit");
});

test("bounded text faults consume completed builders in the original order, dynamic faults preserve them", () => {
  const routines = "PURE ROUTINE second(msg: Bytes) -> Int\nRETURN msg[1]\nEND ROUTINE";
  for (const [body, op, code, consumes] of [
    ['VAR saved: Bytes[1]\nSET saved = "A"\nEMIT out saved\nSET saved = (join "B" "C")', "keep", "capacity", true],
    ['EMIT out "A"\nEMIT out "B"', "say", "output-limit", true],
    ['EMIT out (join "A" (char (second (join "B"))))', "index", "bounds", true],
    ['EMIT out (join "AB" (slice "C" 0 1))', "trim", "text-limit", true],
    ['EMIT out (join "A" (slice "BC" 1 2))', "trim", "span", false],
    ['EMIT out (join "AB" (slice 0 1))', "cut", "text-limit", false],
  ]) for (const dynamic of [false, true]) {
    const p = build("SCRATCH 1\n" + (dynamic ? "BUFFER d: List\n" : "") + body,
      { routines, output: "Bytes", limits: { output: 1, text: 2 } });
    const state = boot(p);
    assert.equal(!!state.job, dynamic);
    const pc = p.code.findLastIndex(row => row.op === op);
    while (state.pc !== pc) assert.ok(advance(p, [], state, [p.code[state.pc]]));
    const expected = copy(state);
    expected.steps++;
    if (!dynamic && consumes) expected.text.length = expected.marks.pop();
    const record = [p.code[pc]];
    assert.throws(() => advance(p, [], state, record), { code });
    assert.deepEqual(state, expected, op);
    assert.equal(state.job?.storage.liveBytes, expected.job?.storage.liveBytes);
    assert.deepEqual(record[3], op === "keep" ? [66, 67] : undefined);
    const result = execute(p, []);
    assert.equal(result.fault.code, code);
    assert.equal(result.steps, expected.steps);
    if (op === "keep") assert.match(result.trace.at(-1), /saved = "BC"$/);
  }
});

test("faulting rows leave the last committed values and text marks intact", () => {
  for (const [source, output, limits, op, code] of [
    ["BUFFER d: Text\nPUSH d 1\nPUSH d 256", "Int", {}, "push", "byte"],
    ["BUFFER d: Map\nINSERT d 1 4\nREMOVE d 3", "Int", {}, "remove", "missing-key"],
    ["BUFFER d: List\nPUSH d 1\nEMIT out (item d 2)", "Int", {}, "item", "bounds"],
    ["BUFFER d: List\nPUSH d 1\nPUSH d 2", "Int", { memory: 11 }, "push", "memory-limit"],
    ['BUFFER d: List\nEMIT out "A"\nEMIT out "B"', "Bytes", { events: 1 }, "say", "event-limit"],
    ["BUFFER d: List\nVAR b: Bytes[1]\nSET b = (text 12)", "Bytes", {}, "keep", "capacity"],
    ["BUFFER d: List\nEMIT out (+ 2147483647 1)", "Int", {}, "add", "overflow"],
  ]) {
    const p = build(source, { output });
    const state = boot(p, limits);
    const pc = p.code.findLastIndex(row => row.op === op);
    while (state.pc !== pc) assert.ok(advance(p, [], state, [p.code[state.pc]]));
    const before = copy(state);
    assert.throws(() => advance(p, [], state, [p.code[state.pc]]), { code });
    assert.deepEqual({ ...state, steps: before.steps }, before);
    assert.equal(state.job.storage.liveBytes, before.job.storage.liveBytes);
    assert.equal(state.job.storage.used(0, () => {}), before.job.storage.used(0, () => {}));
    assert.equal(execute(p, [], limits).fault.code, code);
  }
});
