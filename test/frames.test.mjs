import assert from "node:assert/strict";
import { test } from "node:test";
import { backrooms, compile, createProfile, createTape, execute, Meter, openTape, print, report, run, standalone } from "voidic";
import { advance, boot, copy } from "voidic/ledger/machine";
import { rank } from "voidic/ledger/program";

const library = `UNIT Scoring VERSION 1
EXPORT score
PURE ROUTINE twice(x: Int) -> Int
  VAR total: Int
  REPEAT 2 LIMIT 2
    SET total = (+ total x)
  END REPEAT
  RETURN total
END ROUTINE
PURE ROUTINE score(n: Int) -> Int
  VAR total: Int
  REPEAT 2 LIMIT 2
    SET total = (+ total (twice n))
  END REPEAT
  RETURN total
END ROUTINE
END UNIT Scoring`;
const client = `UNIT Client VERSION 1
USE Scoring VERSION 1 ONLY score
EXPORT main
ENTRY ROUTINE main()
  EFFECTS LOCAL
  YIELDS msg: Bytes
  VAR n: Int
  REPEAT 2 LIMIT 2
    SET n = (+ n 1)
    EMIT msg (join "score " (text (score n)))
  END REPEAT
  RETURN
END ROUTINE
END UNIT Client`;
const expected = ["msg: score 4", "msg: score 8"];
const installed = line => ({ library: true, line });
const build = (options = {}, lib = library, source = client) =>
  compile(source, new Meter(createProfile("backrooms", options)), lib);

test("step into nested library bodies, over a call and out to each caller", () => {
  const { tape } = openTape(client, {}, library);
  const call = tape.run([10]);
  assert.deepEqual(call.stack, [{ name: "main", line: 10 }]);
  const restore = tape.checkpoint();
  const over = restore().step();
  assert.equal(over.line, 9);
  assert.deepEqual(over.output, expected.slice(0, 1));
  assert.equal(tape.stepIn().line, 12);
  assert.equal(tape.stepIn().line, 13);
  const inner = tape.stepIn();
  assert.deepEqual(inner.stack, [
    { name: "main", line: 10 }, { name: "score", ...installed(13) }, { name: "twice", ...installed(5) },
  ]);
  assert.deepEqual(inner.locals, [{ name: "x", value: "1" }, { name: "total", value: "0" }]);
  assert.equal(tape.stepOut().line, 13);
  assert.deepEqual(tape.stepOut(), over);
  assert.deepEqual(tape.stepOut().output, expected);
});

test("sheet and library breakpoints are separate, even with three pending loops and an open text", () => {
  const program = build();
  const tape = createTape(program, []);
  assert.equal(createTape(program, []).run([13]).done, true);
  assert.equal(createTape(program, []).run([12]).stack.at(-1).name, "main");
  const held = tape.run([installed(6)]);
  assert.equal(held.stack.length, 3);
  const checkpoint = tape.checkpoint();
  const secondPass = tape.run([installed(6)]);
  assert.equal(secondPass.locals.at(-1).value, "1");
  assert.deepEqual(checkpoint().run([installed(6)]), secondPass);
  held.stack[0].line = 0;
  held.locals.length = 0;
  assert.equal(checkpoint().view().stack[0].line, 10);
  assert.equal(checkpoint().view().locals.length, 2);
  const done = tape.run();
  assert.deepEqual(done.output, expected);
  assert.deepEqual(checkpoint().run(), done);
  assert.deepEqual(checkpoint().run(), done);

  const state = boot(program);
  while (state.frames.length < 2 || !state.loops.length) assert.ok(advance(program, [], state, [program.code[state.pc]]));
  const saved = copy(state);
  assert.deepEqual(saved.frames.map(frame => frame.loops), [[2], [2]]);
  assert.deepEqual(saved.loops, [2]);
  assert.deepEqual(saved.marks, [0]);
  assert.equal(String.fromCharCode(...saved.text), "score ");
  for (const frame of state.frames) {
    frame.registers.fill(99);
    frame.loops.length = 0;
  }
  state.loops.length = state.text.length = state.marks.length = 0;
  while (advance(program, [], saved, [program.code[saved.pc]])) {}
  assert.deepEqual(saved.events.map(print), expected);
});

test("fault stack and trace retain caller sites, routine locals and the library failure", () => {
  const program = build({}, library.replace("(+ total x)", "(/ x total)"));
  const batch = execute(program, []);
  assert.equal(batch.fault.code, "zero-divisor");
  assert.equal(batch.line, 10);
  assert.equal(batch.fault.library, true);
  assert.equal(batch.fault.line, 6);
  assert.equal(batch.fault.column, program.code.find(row => row.op === "div").at.column);
  assert.deepEqual(batch.stack, [
    { name: "main", line: 10 }, { name: "score", ...installed(13) }, { name: "twice", ...installed(6) },
  ]);
  assert.match(batch.trace.join("\n"), /CALL score[\s\S]*CALL twice[\s\S]*Library twice L6/);
  const tape = createTape(program, []);
  const fault = tape.run();
  assert.equal(fault.error, report(batch.fault));
  assert.deepEqual(fault.stack, batch.stack);
  assert.deepEqual(tape.checkpoint()().stepOut(), fault);
  assert.equal(fault.steps, batch.steps);
});

test("faults in inline arguments at ENTRY keep compact columns only on framed programs", () => {
  const lib = `UNIT Math VERSION 1
EXPORT divide
PURE ROUTINE divide(n: Int) -> Int
  RETURN (+ 1 (/ 8 n))
END ROUTINE
END UNIT Math`;
  const source = `UNIT M VERSION 1
USE Math VERSION 1 ONLY divide
EXPORT main
PURE ROUTINE after(n: Int) -> Int
  LET x = n
  RETURN x
END ROUTINE
ENTRY ROUTINE main()
  EFFECTS LOCAL
  YIELDS out: Int
  EMIT out (after (divide 0))
  RETURN
END ROUTINE
END UNIT M`;
  for (const framed of [false, true]) {
    const program = build({}, lib, framed ? source : source.replace("LET x = n", "! inline").replace("RETURN x", "RETURN n"));
    const batch = execute(program, []), tape = createTape(program, []);
    assert.equal(batch.line, 11);
    assert.equal(batch.fault.code, "zero-divisor");
    assert.equal(batch.fault.library, true);
    assert.equal(batch.fault.line, 4);
    assert.equal(batch.fault.column, framed ? 15 : undefined);
    assert.deepEqual(batch.stack, framed ? [{ name: "main", line: 11 }] : undefined);
    assert.equal(tape.run([11]).steps, 0);
    const restore = tape.checkpoint();
    const end = tape.stepIn();
    assert.equal(end.error, report(batch.fault));
    assert.deepEqual(end.stack, batch.stack);
    assert.deepEqual(restore().run(), end);
  }
});

test("nested inline helpers fault in their own source while the active frame keeps its caller site", () => {
  const math = `UNIT Math VERSION 1
EXPORT helper
PURE ROUTINE helper(x: Int) -> Int
  RETURN (divide x)
END ROUTINE
PURE ROUTINE divide(x: Int) -> Int
  RETURN (/ 1 x)
END ROUTINE
END UNIT Math`;
  const wrapper = `UNIT Wrap VERSION 1
USE Math VERSION 1 ONLY helper
EXPORT score
PURE ROUTINE score(x: Int) -> Int
  LET y = (helper x)
  RETURN y
END ROUTINE
END UNIT Wrap`;
  const main = `UNIT M VERSION 1
USE Wrap VERSION 1 ONLY score
EXPORT main
ENTRY ROUTINE main()
  EFFECTS LOCAL
  YIELDS out: Int
  EMIT out (score 0)
  RETURN
END ROUTINE
END UNIT M`;
  for (const libraryFrame of [false, true]) {
    const source = (libraryFrame ? math : wrapper) + "\n" + main;
    const program = build({}, libraryFrame ? wrapper : math, source);
    const batch = execute(program, []), tape = createTape(program, []);
    assert.deepEqual([batch.fault.library, batch.fault.line, batch.fault.column], [libraryFrame ? undefined : true, 7, 10]);
    assert.deepEqual(batch.stack, [
      { name: "main", line: libraryFrame ? 16 : 15 },
      { name: "score", line: 5, ...(libraryFrame && { library: true }) },
    ]);
    assert.deepEqual(tape.stepIn().stack, batch.stack);
    const restore = tape.checkpoint(), end = tape.run();
    assert.equal(end.line, 5);
    assert.equal(end.error, report(batch.fault));
    assert.deepEqual(end.stack, batch.stack);
    assert.deepEqual(restore().stepIn(), end);
  }
});

test("an early return discards only its own loop, and a checkpoint owns every suspended cell image", () => {
  const source = `UNIT Read VERSION 1
EXPORT main
PURE ROUTINE first(x: Fixed) -> Fixed
  REPEAT 2 LIMIT 2
    VAR data: Fixed[2]
    SET data[0] = x
    RETURN (+ data[0] data[1])
  END REPEAT
  RETURN (fixed 0)
END ROUTINE
PURE ROUTINE remember(x: Fixed) -> Fixed
  VAR saved: Fixed[1]
  SET saved[0] = x
  LET a = (first x)
  RETURN (+ a saved[0])
END ROUTINE
ENTRY ROUTINE main()
  EFFECTS LOCAL
  YIELDS output: Bytes
  VAR values: Fixed[1]
  SET values[0] = (fixed -750)
  REPEAT 2 LIMIT 2
    EMIT output (text (remember values[0]))
  END REPEAT
  RETURN
END ROUTINE
END UNIT Read`;
  const program = compile(source), tape = createTape(program, []);
  const held = tape.run([7]);
  assert.equal(held.stack.length, 3);
  assert.deepEqual(held.locals, [{ name: "x", value: "-0.750" }, { name: "data", value: "[-0.750, 0.000]" }]);
  const restore = tape.checkpoint();
  const done = tape.run();
  assert.deepEqual(done.output, ["output: -1.500", "output: -1.500"]);
  assert.ok(done.steps < tape.worst);
  assert.deepEqual(restore().run(), done);
  const state = boot(program);
  while (program.code[state.pc].line !== 7) assert.ok(advance(program, [], state, [program.code[state.pc]]));
  const kept = copy(state);
  for (const frame of state.frames) frame.cells.fill(99);
  state.cells.fill(99);
  while (advance(program, [], kept, [program.code[kept.pc]])) {}
  assert.deepEqual(kept.events.map(print), done.output);
});

test("work includes each call's fresh slots, and nested limits bound actual work", () => {
  const program = build();
  const tape = createTape(program, []);
  const batch = execute(program, []);
  assert.deepEqual(batch.events.map(print), expected);
  assert.equal(batch.steps, tape.run().steps);
  assert.equal(batch.steps, program.worst);
  assert.equal(tape.worst, program.worst);
  assert.equal(batch.steps, rank(program.code, program.refs, [], program.profile, program.routines, program.memory));
  assert.throws(() => rank(program.code, program.refs), /requires.*routines/);
  assert.equal(batch.trace.filter(line => line.includes("CALL twice")).length, 4);
  const unused = build({}, library.replace("END UNIT Scoring", `PURE ROUTINE unused(n: Int) -> Int
    REPEAT 1 LIMIT 100
    END REPEAT
    RETURN n
  END ROUTINE
END UNIT Scoring`));
  assert.equal(unused.worst, program.worst);
  assert.ok(createTape(unused, []).bytes > tape.bytes);
  assert.throws(() => build({}, library.replaceAll("LIMIT 2", "LIMIT 10000").replace("  RETURN total", `  REPEAT 1 LIMIT 10000
    REPEAT 1 LIMIT 10000
    END REPEAT
  END REPEAT
  RETURN total`), client.replace("LIMIT 2", "LIMIT 10000")), { code: "rank-overflow" });
  for (let steps = 1; steps <= program.worst; steps++) {
    const limited = build({ steps });
    const result = execute(limited, []);
    const stop = createTape(limited, []).run();
    assert.equal(stop.steps, result.steps);
    assert.ok(stop.steps <= steps);
    assert.deepEqual(stop.events, result.events);
    assert.deepEqual(stop.stack, result.stack ?? [{ name: "main", line: 12 }]);
    assert.equal(result.fault?.code, steps < program.worst ? "work-limit" : undefined);
  }
});

test("a short call budget refuses setup before allocating or replacing caller storage", () => {
  const program = build();
  const call = createTape(program, []).run([10]);
  const code = program.code;
  const index = code.findIndex(row => row.op === "call");
  const untilCall = code.slice(0, index).filter(row => row.line === 10).length;
  const limited = build({ steps: call.steps + untilCall + 1 });
  const state = boot(limited);
  while (state.pc !== index) assert.ok(advance(limited, [], state, [limited.code[state.pc]]));
  const before = copy(state);
  assert.throws(() => advance(limited, [], state, [limited.code[state.pc]]), { code: "work-limit" });
  assert.deepEqual(state, { ...before, steps: before.steps + 1 });
});

test("live frame storage includes caller buffers, control, registers, loops and cell images", () => {
  const lib = library.replace("VAR total: Int", "VAR total: Int, data: Int[3]");
  const program = build({}, lib);
  const peak = 3 * 4 + backrooms.limits.text + 4 + program.routines.reduce((n, fn) =>
    n + 12 + fn.memory + fn.registers.length * 4, 0);
  assert.throws(() => build({ memory: peak - 1 }, lib), { code: "memory" });
  const exact = build({ memory: peak }, lib);
  const bytes = 4 * (exact.code.length + exact.constants.length + exact.registers.length) + peak
    + exact.texts.flat().length + exact.args.flat().length * 4 + 16 * exact.routines.length + 12;
  assert.equal(createTape(exact, []).bytes, bytes);
  assert.deepEqual(execute(exact, []).events.map(print), expected);
});

test("Fixed exact intermediates, ties away from zero, checked range and text agree across both profiles", () => {
  const cases = [
    ["*", 1, 499, 0], ["*", 1, 500, 1], ["*", -1, 500, -1], ["*", 1, -500, -1],
    ["/", 1, 2000, 1], ["/", -1, 2000, -1], ["/", -1, -2000, 1], ["/", 1, 2001, 0],
    ["*", -2147483648, 1000, -2147483648], ["/", 2147483647, 1000, 2147483647],
    ["*", 2147483647, 2147483647, "overflow"], ["/", -2147483648, -1000, "overflow"],
    ["+", 2147483647, 1, "overflow"], ["-", -2147483648, 1, "overflow"], ["/", 7, 0, "zero-divisor"],
  ];
  for (const profile of [backrooms, standalone]) {
    for (const [op, x, y, expected] of cases) {
      const text = `PRINT (scaled (${op} (fixed ${x}) (fixed ${y})))`;
      const result = execute(compile(text, new Meter(profile)), []);
      if (typeof expected === "string") assert.equal(result.fault?.code, expected, text);
      else assert.equal(result.events[0].value, expected, text);
    }
    for (const [raw, formatted] of [[0, "0.000"], [-1, "-0.001"], [-1500, "-1.500"], [2147483647, "2147483.647"]]) {
      const result = run(`PRINT (text (fixed ${raw}))`, {}, "", profile);
      assert.deepEqual(result.lines, ["message: " + formatted]);
    }
  }
});
