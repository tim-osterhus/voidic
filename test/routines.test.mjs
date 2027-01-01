import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backrooms, compile, createCompiler, createProfile, createTape, execute, LedgerError, Meter, report, run, standalone,
} from "voidic";

const pure = (signature, body) => `PURE ROUTINE ${signature}\n${body}\nEND ROUTINE`;
const sheet = (body, declarations = "", output = "Int", uses = "", ports = "") => [
  "UNIT Test VERSION 1", uses, "EXPORT main", declarations, `ENTRY ROUTINE main(${ports})`,
  "EFFECTS LOCAL USING NONE", "YIELDS out: " + output, body, "RETURN", "END ROUTINE", "END UNIT Test",
].filter(Boolean).join("\n");
const library = `UNIT Routes VERSION 1
EXPORT score
PURE ROUTINE score(base: Int, count: Int) -> Int
REQUIRES (>= count 0)
ENSURES (>= result base)
VAR points: Int[2]
SET points[0] = base
REPEAT count LIMIT 3
  LET step = (bump points[1])
  SET points[1] = step
END REPEAT
IF (= count 0)
  RETURN base
ELSE
  RETURN (sum points)
END IF
END ROUTINE
PURE ROUTINE bump(n: Int) -> Int
LET next = (+ n 1)
RETURN next
END ROUTINE
END UNIT Routes`;
const client = sheet("EMIT out (score (score 2 0) 3)\nEMIT out (score 1 2)", "", "Int", "USE Routes VERSION 1 ONLY score");

test("one indexed definition per framed library routine, with fresh parameters, cells and locals", () => {
  const program = compile(client, new Meter(), library);
  const [score, bump] = program.routines;
  assert.deepEqual(program.routines.map(fn => fn.name), ["score", "bump"]);
  assert.equal(program.code[score.start - 1].op, "halt");
  assert.equal(score.end, bump.start);
  assert.equal(bump.end, program.code.length);
  assert.equal(score.params, 2);
  assert.equal(score.memory, 8);
  assert.deepEqual(score.locals.slice(0, 2).map(local => [local.slot, local.from, local.to]),
    [[0, score.start, score.end], [1, score.start, score.end]]);
  assert.equal(program.args.length, 4);
  assert.deepEqual(program.code.filter(row => row.op === "call").map(row => row.b), [0, 0, 0, 1]);
  assert.equal(program.code.filter(row => row.op === "ret").length, 3);
  for (const row of program.code.slice(score.start)) {
    assert.deepEqual(row.at, { line: row.line, column: row.at.column, library: true });
  }
  const result = execute(program, []);
  assert.deepEqual(result.events.map(event => event.value), [5, 3]);
  assert.ok(result.steps <= program.worst);
  assert.equal(result.trace.filter(line => line.includes("CALL bump")).length, 5);
  assert.equal(result.trace.filter(line => line.includes("ENSURES score")).length, 3);
  for (const [source, lib, code, line] of [
    [client.replace("2 0", "2 -1"), library, "requires", 4],
    [client, library.replace("RETURN base", "RETURN 0"), "ensures", 5],
    [client, library.replace("RETURN (sum points)", "RETURN -1"), "ensures", 5],
  ]) {
    const { fault } = execute(compile(source, new Meter(), lib), []);
    assert.equal(fault.code, code);
    assert.equal(fault.line, line);
    assert.equal(fault.library, true);
  }
});

test("arguments run once in source order, including unused arguments and reversed comparisons", () => {
  const definitions = [
    pure("first(x: Int, y: Int) -> Int", "LET original = x\nRETURN original"),
    pure("checked(x: Int) -> Int", "REQUIRES (> x 0)\nLET n = x\nRETURN n"),
  ].join("\n");
  const fault = expression => execute(compile(sheet("EMIT out " + expression, definitions)), []).fault.code;
  assert.equal(fault("(first (checked 0) (/ 1 0))"), "requires");
  assert.equal(fault("(first (/ 1 0) (checked 0))"), "zero-divisor");
  assert.equal(fault("(first 1 (checked 0))"), "requires");
  const source = sheet(`VAR n: Int
SET n = 6
SET n = (first (checked (+ n 1)) (checked n))
IF (> (checked n) (checked 2))
  EMIT out n
END IF`, definitions);
  const result = run(source);
  assert.deepEqual(result.lines, ["out: 7"]);
  assert.deepEqual(result.trace.filter(line => line.includes("CALL ")).map(line => line.split("CALL ")[1]),
    ["checked", "checked", "first", "checked", "checked"]);
});

test("an inline library wrapper retains the caller and a compact location for its framed call", () => {
  const wrapper = pure("wrap(n: Int) -> Int", "RETURN (score n 2)");
  const lib = library.replace("EXPORT score", "EXPORT wrap\n" + wrapper);
  const source = sheet("EMIT out (wrap 4)", "", "Int", "USE Routes VERSION 1 ONLY wrap");
  const program = compile(source, new Meter(), lib);
  const row = program.code[0];
  assert.equal(row.op, "call");
  assert.equal(row.line, 7);
  assert.deepEqual(row.at, { line: 4, column: 8, library: true });
  assert.deepEqual(execute(program, []).events, [{ tag: "out", value: 6 }]);
});

const base = definition => `UNIT Base VERSION 1\nEXPORT pick\n${definition}\nEND UNIT Base`;
const override = definition => base(definition) + "\n" + sheet("EMIT out (score 0)", "", "Int", "USE Score VERSION 1 ONLY score");
const scoreLibrary = `${base(pure("pick(x: Int) -> Int", "RETURN x"))}
UNIT Score VERSION 1
USE Base VERSION 1 ONLY pick
EXPORT score
PURE ROUTINE score(x: Int) -> Int
LET y = (pick x)
RETURN y
END ROUTINE
END UNIT Score`;

test("an inline sheet override faults at the real expression and stops only at the library caller", () => {
  for (const [body, code, line, column, type] of [
    ["RETURN (/ 1 x)", "zero-divisor", 4, 8, "Int"],
    ["REQUIRES (> x 0)\nRETURN x", "requires", 4, 10, "Int"],
    ["ENSURES (> result 0)\nRETURN x", "ensures", 4, 9, "Int"],
    ["RETURN (text (/ 1 x))", "zero-divisor", 4, 14, "Bytes"],
  ]) {
    const source = override(pure("pick(x: Int) -> " + type, body));
    const lib = type === "Bytes" ? scoreLibrary.replace("(pick x)", "(size (pick x))") : scoreLibrary;
    const program = compile(source, new Meter(), lib);
    const { fault, stack } = execute(program, []);
    assert.deepEqual([fault.code, fault.library, fault.line, fault.column], [code, undefined, line, column]);
    assert.deepEqual(stack, [{ name: "main", line: source.split("\n").indexOf("EMIT out (score 0)") + 1 },
      { name: "score", line: 11, library: true }]);
    const rows = program.code.slice(program.routines[0].start);
    assert.deepEqual(rows.flatMap(row => row.stops ?? []), [11, 12]);
    const tape = createTape(program, []);
    assert.equal(tape.run([{ library: true, line: 4 }]).line, 11);
    const paused = tape.checkpoint();
    const failed = tape.stepIn();
    assert.equal(failed.done, true);
    assert.deepEqual(failed.stack, stack);
    assert.equal(failed.error, report(fault));
    assert.deepEqual(paused().run(), failed);
  }
});

test("nested inline calls retain same-file stops and the owner of each suspended frame", () => {
  const lib = scoreLibrary.replace("LET y = (pick x)", "LET y = (inner x)")
    .replace("END UNIT Score", pure("inner(x: Int) -> Int", "RETURN (pick x)") + "\nEND UNIT Score")
    + "\nUNIT Math VERSION 1\nEXPORT div\n" + pure("div(x: Int) -> Int", "RETURN (/ 1 x)") + "\nEND UNIT Math";
  const source = override(pure("pick(x: Int) -> Int", "RETURN (leaf x)") + "\n" +
    pure("leaf(x: Int) -> Int", "LET z = x\nRETURN (div z)")).replace("EXPORT pick", "USE Math VERSION 1 ONLY div\nEXPORT pick");
  const program = compile(source, new Meter(), lib);
  const { fault, stack } = execute(program, []);
  assert.deepEqual([fault.code, fault.library, fault.line, fault.column], ["zero-divisor", true, 21, 8]);
  assert.deepEqual(stack, [{ name: "main", line: 18 }, { name: "score", library: true, line: 15 }, { name: "leaf", line: 9 }]);
  const tape = createTape(program, []);
  assert.equal(tape.stepIn().line, 11);
  assert.equal(tape.stepIn().line, 15);
  assert.equal(tape.stepIn().line, 8);
  const end = tape.run();
  assert.equal(end.error, report(fault));
  assert.deepEqual(end.stack, stack);
});

test("located ENTRY rows use compact copies only on programs with frames", () => {
  const source = sheet("EMIT out (pick 5)", "", "Int", "USE Base VERSION 1 ONLY pick");
  const old = base(pure("pick(x: Int) -> Int", "RETURN (+ (* x 2) 1)"));
  const lib = old.replace("END UNIT Base", pure("other() -> Int", "LET x = 1\nRETURN x") + "\nEND UNIT Base");
  const legacy = compile(source, new Meter(), old);
  assert.equal(legacy.code[0].at.kind, "call");
  const clean = compile(source, new Meter(), lib);
  const rows = clean.code.slice(0, clean.routines[0].start);
  assert.deepEqual(rows, legacy.code.map(row => row.at
    ? { ...row, at: { line: row.at.line, column: row.at.column, library: true } } : row));
  const driver = createCompiler();
  const first = driver.compile(source, new Meter(), lib);
  first.code[0].at.line = 200;
  first.code[0].stops.push(200);
  first.code[1].at.column = 900;
  assert.deepEqual(driver.compile(source, new Meter(), lib), clean);
  assert.deepEqual(driver.compile(source, new Meter(), old), legacy);
});

test("inline text, list and scalar routines compose with framed calls without capturing names", () => {
  const definitions = [
    pure("add(x: Int, data: Int[]) -> Int", "RETURN (+ x (sum data))"),
    pure("show(prefix: Bytes, x: Int, data: Int[]) -> Bytes", "RETURN (join prefix (text (add x data)))"),
    pure("next(x: Int) -> Int", "VAR data: Int[1]\nSET data[0] = 1\nRETURN (add x data)"),
  ].join("\n");
  const source = sheet(`VAR data: Int[2]
SET data[0] = 4
EMIT out (join "[" (show "a" (next 3) data) "]")
EMIT out (text (size (show "b" (next 6) data)))`, definitions, "Bytes");
  assert.deepEqual(run(source).lines, ["out: [a8]", "out: 3"]);
  const legacy = compile(sheet('EMIT out (show "a" (add 1 values) values)',
    definitions.slice(0, definitions.indexOf("PURE ROUTINE next")), "Bytes", "", "values: Port<Int>"));
  assert.ok(!("routines" in legacy) && !("args" in legacy));
  assert.deepEqual(execute(legacy, [[1, 2]]).events[0].value, [97, 55]);
});

test("bad unused definitions, effects, paths and direct or indirect cycles are refused", () => {
  const bad = (body, signature = "f(x: Int) -> Int") => pure(signature, body);
  for (const [code, definition] of [
    ["assignment", bad("SET x = 2\nRETURN x")],
    ["duplicate", bad("LET x = 2\nRETURN x")],
    ["assignment", bad("LET y = x\nSET y = 2\nRETURN y")],
    ["type", bad("IF TRUE\nRETURN TRUE\nELSE\nRETURN x\nEND IF")],
    ["return", bad("IF TRUE\nRETURN x\nEND IF")],
    ["return", bad("REPEAT 1 LIMIT 1\nRETURN x\nEND REPEAT")],
    ["name", bad("IF TRUE\nLET y = 2\nEND IF\nRETURN y")],
    ["port", bad("LET n = port[0]\nRETURN n")],
    ["effect", bad("LET n = (load 0)\nRETURN n")],
    ["effect", bad("LET n = (size (slice 0 2))\nRETURN n")],
    ["effect", bad("STORE 0 x\nRETURN x")],
    ["effect", bad("IF FALSE\nEMIT out x\nEND IF\nRETURN x")],
    ["statement", bad("GO TO skip\nMARK skip\nRETURN x")],
    ["signature", bad("LET y = 1\nRETURN y", "f(x: Int[]) -> Int")],
    ["signature", bad('LET y = x\nRETURN "a"', "f(x: Int) -> Bytes")],
    ["recursion", bad("LET y = x\nRETURN (f y)")],
    ["recursion", bad("LET y = (g x)\nRETURN y") + "\n" + pure("g(x: Int) -> Int", "RETURN (f x)")],
    ["recursion", bad("ENSURES (= result (f x))\nLET y = x\nRETURN y")],
  ]) {
    const source = sheet("EMIT out 1", definition, "Int", "", "port: Port<Int>");
    assert.throws(() => compile(source), { code }, definition);
  }
  const def = bad("LET y = x\nRETURN y");
  assert.throws(() => compile(sheet("EMIT out (f FALSE)", def)), { code: "type" });
  assert.throws(() => compile(sheet("EMIT out (f 1 2)", def)), { code: "arity" });
});

test("ENTRY and framed statement checks report the first bounds or type error in source order", () => {
  const bounds = "SET data[2] = 1", type = "SET data[0] = TRUE";
  for (const [first, second, code] of [[bounds, type, "bounds"], [type, bounds, "type"]]) {
    const body = ["VAR data: Int[2]", first, second].join("\n");
    for (const source of [sheet(body), sheet("EMIT out 0", pure("f() -> Int", body + "\nRETURN 1"))]) {
      const compiler = createCompiler();
      const line = source.split("\n").indexOf(first) + 1;
      for (const build of [compile, compiler.compile, compiler.compile]) assert.throws(() => build(source), { code, line });
    }
  }
});

test("Fixed values stay typed across frame boundaries, returns, locals and comparisons", () => {
  const definitions = [
    pure("larger(a: Fixed, b: Fixed) -> Bool", "LET answer = (> a b)\nRETURN answer"),
    pure("pick(a: Fixed, b: Fixed) -> Fixed", `ENSURES (>= result b)
IF (larger a b)
  RETURN a
END IF
RETURN b`),
  ].join("\n");
  const source = sheet(`VAR data: Fixed[2], total: Fixed
SET data[0] = (fixed -12)
REPEAT 2 LIMIT 2
  VAR delta: Fixed
  SET delta = (+ delta (fixed 750))
  SET total = (+ total delta)
END REPEAT
EMIT out (text (pick data[0] total))
EMIT out (text (- data[1] total))`, definitions, "Bytes");
  for (const profile of [backrooms, standalone]) {
    assert.deepEqual(run(source, {}, "", profile).lines, ["out: 1.500", "out: -1.500"]);
    for (const [expr, expected] of [
      ["(* (fixed -1) (fixed 500))", -1], ["(/ (fixed 1) (fixed 2000))", 1],
      ["(/ (fixed 1) (fixed -2000))", -1], ["(* (fixed 2147483647) (fixed 1000))", 2147483647],
    ]) assert.deepEqual(run(`PRINT (scaled ${expr})`, {}, "", profile).lines, ["message: " + expected]);
    for (const [expr, code] of [
      ["(+ (fixed 2147483647) (fixed 1))", "overflow"], ["(* (fixed 2147483647) (fixed 1001))", "overflow"],
      ["(/ (fixed 1000) (fixed 0))", "zero-divisor"],
    ]) assert.equal(execute(compile(`PRINT (scaled ${expr})`, new Meter(profile)), []).fault.code, code);
  }
  for (const expr of ["(fixed 1)", "(scaled 1)", "(fixed FALSE)", "(+ (fixed 1) 1)", "(mod (fixed 2) (fixed 1))"]) {
    assert.throws(() => compile("PRINT " + expr), { code: "type" });
    assert.throws(() => compile(sheet("EMIT out " + expr)), { code: "type" });
  }
});

test("existing record and routine names win over numeric extensions", () => {
  const old = [pure("fixed(x: Int) -> Int", "RETURN (+ x 2)"), pure("scaled(x: Int) -> Int", "RETURN (* x 3)")].join("\n");
  assert.deepEqual(run(sheet("EMIT out (scaled (fixed 1))", old)).lines, ["out: 9"]);
  const record = "RECORD Fixed\nn: Int\nEND RECORD";
  assert.deepEqual(run(sheet("VAR f: Fixed\nSET f = (Fixed 7)\nEMIT out f.n", record)).lines, ["out: 7"]);
});

test("cached output owns deep copies and invalidates edited framed libraries and callers", () => {
  const compiler = createCompiler();
  const build = (source, lib) => compiler.compile(source, new Meter(), lib);
  const program = build(client, library);
  const frame = program.routines[0];
  frame.locals[2].type.length = 200;
  frame.registers[0].name = "other";
  frame.cells[0] = 400;
  program.code[frame.start].at.line = 0;
  program.args[0][0] = 32;
  for (const [source, lib] of [
    [client, library], [client.replace("2 0", "9 0"), library], [client, library.replace("+ n 1", "+ n 2")], [client, library],
  ]) assert.deepEqual(build(source, lib), compile(source, new Meter(), lib));
  assert.throws(() => build(client, library.replace("RETURN next", "RETURN FALSE")), { code: "type", library: true });
  assert.deepEqual(compiler.graph(), []);
  assert.ok(compiler.stats().checkHits && compiler.stats().generateHits);
});

test("framed work and node refusals agree at every allowance, including a checked-body cache hit", () => {
  const exact = new Meter();
  compile(client, exact, library);
  const target = createProfile("backrooms", { compile: exact.work, nodes: exact.nodes });
  const compiler = createCompiler(target);
  function result(build, key, used) {
    const meter = Object.assign(new Meter(target), { [key]: used });
    try {
      return { program: build(client, meter, library), ...meter };
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return { failure: report(error), ...meter };
    }
  }
  for (const key of ["work", "nodes"]) {
    for (let used = 0; used <= exact[key]; used++) {
      assert.deepEqual(result(compiler.compile, key, used), result(compile, key, used), key + " " + used);
    }
  }
});

test("static image, row, parameter and register limits include unused framed bodies", () => {
  const def = pure("f(a: Int, b: Int) -> Int", "VAR data: Int[3]\nLET c = (+ a b)\nRETURN c");
  const source = sheet("VAR own: Int[1]\nEMIT out 0", def);
  for (const [key, allowed, code] of [["memory", 16, "memory"], ["rows", 4, "code-limit"],
    ["params", 2, "signature"], ["registers", 4, "registers"]]) {
    const build = n => compile(source, new Meter(createProfile("backrooms", { [key]: n })));
    assert.equal(build(allowed).worst, 2);
    assert.throws(() => build(allowed - 1), { code });
  }
});
