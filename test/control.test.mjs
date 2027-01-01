import assert from "node:assert/strict";
import { test } from "node:test";
import { backrooms, compile, createCompiler, createProfile, execute, LedgerError, Meter, report, standalone } from "voidic";

const pure = (name, body) => `PURE ROUTINE ${name}(n: Int) -> Int\n${body}\nEND ROUTINE`;
const sheet = (body, definitions = "", ports = "") => [
  "UNIT M VERSION 1", "EXPORT main", definitions, `ENTRY ROUTINE main(${ports})`,
  "EFFECTS LOCAL", "YIELDS out: Int", body, "RETURN", "END ROUTINE", "END UNIT M",
].filter(Boolean).join("\n");
const build = (source, limits = {}) => compile(source, new Meter(createProfile("standalone", limits)));
const values = program => {
  const result = execute(program, []);
  assert.equal(result.fault, undefined);
  return result.events.map(event => event.value);
};
const count = pure("countdown", `REQUIRES (>= n 0)
ENSURES (= result n)
IF (= n 0)
  RETURN 0
END IF
RETURN (+ 1 (countdown (- n 1)))`);

test("only standalone accepts new statements, buffer queries and framed recursion", () => {
  for (const statement of ["WHILE TRUE\nEND WHILE", "BUFFER a: List", "PUSH a 1", "POP a", "INSERT a 1 2",
    "REMOVE a 2", "RELEASE a", "RECEIVE n", "LET n = (used a)", "LET n = (item a 0)", "LET n = (contains a 1)"]) {
    for (const profile of [backrooms, createProfile("backrooms", { loops: 2 })]) {
      assert.throws(() => compile(sheet(statement), new Meter(profile)), { code: "target", line: 6 });
    }
  }
  const source = sheet("EMIT out (countdown 40)", count);
  assert.throws(() => compile(source), { code: "recursion" });
  const program = build(source);
  assert.equal(program.worst, Infinity);
  assert.equal(program.dynamic, true);
  assert.equal(program.routines.length, 1);
  assert.deepEqual(program.code.filter(row => row.op === "call").map(row => row.b), [0, 0]);
  assert.deepEqual(values(program), [40]);
  assert.equal(execute(build(source.replace("countdown 40", "countdown -1")), []).fault.code, "requires");
  assert.equal(execute(build(source.replace("RETURN 0", "RETURN 1")), []).fault.code, "ensures");
});

test("WHILE reevaluates from a stopped row and clears nested locals on each pass", () => {
  const source = sheet(`VAR x: Int
WHILE (< x 3)
  VAR a: Int[2], y: Int
  SET a[0] = (+ a[0] 1)
  REPEAT 2 LIMIT 2
    SET y = (+ y a[0])
  END REPEAT
  IF (> x 0)
    EMIT out y
  END IF
  SET x = (+ x 1)
END WHILE
EMIT out x`);
  const program = build(source);
  const back = program.code.find((row, pc) => row.op === "jmp" && row.a < pc);
  assert.deepEqual(program.code[back.a].stops, [7]);
  assert.equal(program.code[back.a].op, "lt");
  assert.equal(program.code[program.code[back.a + 2].b].line, 18);
  assert.equal(program.worst, Infinity);
  assert.deepEqual(values(program), [2, 2, 3]);
  assert.throws(() => build(source, { loops: 1 }), { code: "repeat" });
  assert.throws(() => build(source.replace("EMIT out x", "EMIT out y")), { code: "name" });
  assert.throws(() => build(sheet("WHILE 1\nEND WHILE")), { code: "type", line: 6, column: 7 });
  assert.throws(() => build(sheet("WHILE TRUE\nEND IF")), { code: "BLOCK", line: 7 });
  const finite = build(sheet("REPEAT 2 LIMIT 2\nEMIT out 1\nEND REPEAT"));
  assert.equal(finite.worst, 6);
  assert.ok(!("dynamic" in finite) && !("buffers" in finite));
});

test("a cycle must cross a real frame, even in an unused body, inline wrapper or contract", () => {
  const a = pure("a", "RETURN (b n)");
  const b = pure("b", "IF (= n 0)\nRETURN 7\nEND IF\nRETURN (a (- n 1))");
  const both = a + "\n" + b;
  const program = build(sheet("EMIT out (a 12)", both));
  assert.equal(program.routines.length, 1);
  assert.deepEqual(values(program), [7]);
  assert.equal(build(sheet("EMIT out 1", both)).worst, 2);
  assert.equal(build(sheet("EMIT out 1", pure("idle", "WHILE TRUE\nEND WHILE\nRETURN n"))).worst, 2);
  for (const bad of [pure("a", "RETURN (a n)"), a + "\n" + pure("b", "RETURN (a n)"),
    pure("a", "ENSURES (= result (a n))\nRETURN n")]) {
    assert.throws(() => build(sheet("EMIT out 1", count + "\n" + bad)), { code: "recursion" });
  }
  const contract = pure("a", "ENSURES (= result (a n))\nLET x = n\nRETURN x");
  assert.equal(build(sheet("EMIT out (a 0)", contract)).dynamic, true);
  const many = Array.from({ length: 40 }, (_, i) =>
    pure("r" + i, `IF (= n 0)\nRETURN ${i}\nEND IF\nRETURN (r${(i + 1) % 40} (- n 1))`)).join("\n");
  const cycle = build(sheet("EMIT out (r0 45)", many));
  assert.equal(cycle.routines.length, 40);
  assert.equal(cycle.dynamic, true);
  assert.deepEqual(values(cycle), [5]);
  // Breaking the last edge restores the old depth refusal, even if the chain is unused.
  const finite = many.replace("RETURN (r0 (- n 1))", "RETURN n");
  assert.throws(() => build(sheet("EMIT out 1", finite)), { code: "depth", line: 3 + 32 * 6 });
});

test("ordinary names, including earlier user-defined routines, retain their meanings", () => {
  const defs = ["item", "used", "contains"].map(name => pure(name, "RETURN (+ n 1)")).join("\n");
  for (const profile of [backrooms, standalone]) {
    const program = compile(sheet("VAR while: Int, receive: Int\nLET buffer = 9\nEMIT out (item (used (contains buffer)))", defs),
      new Meter(profile));
    assert.deepEqual(values(program), [12]);
    assert.equal(program.dynamic, undefined);
  }
});

test("record constructors keep their original value error, location and work charges", () => {
  for (const name of ["Item", "Used", "Contains"]) {
    const record = `RECORD ${name}\nx: Int, y: Int\nEND RECORD`;
    const bad = sheet(`LET y = (${name} 1 2)`, record);
    for (const profile of [backrooms, standalone]) {
      const driver = createCompiler(profile);
      for (const compileText of [compile, driver.compile, driver.compile]) {
        const meter = new Meter(profile);
        assert.throws(() => compileText(bad, meter), {
          code: "call", line: 9, column: 9,
          message: `(${name} …) fills a whole ${name}. Use it alone, as in SET item = (${name} …).`,
        });
        assert.deepEqual([meter.work, meter.nodes], [name === "Contains" ? 278 : 270, 17]);
      }
      const good = sheet(`VAR p: ${name}\nSET p = (${name} 1 2)\nEMIT out p.y`, record);
      assert.deepEqual(values(driver.compile(good)), [2]);
    }
    assert.throws(() => build(sheet(`BUFFER data: Map\nLET y = (${name.toLowerCase()} data 0)`, record)), { code: "call" });
  }
});

test("buffer value hints respect visible queries and the statement list follows the current routine", () => {
  for (const expression of ["data", "(size DATA)", "Data[0]"]) {
    assert.throws(() => build(sheet(`BUFFER Data: List\nLET y = ${expression}`)), {
      code: "type", line: 7, column: 9, message: "Data is a List buffer. Use (used Data) or (item Data index).",
    });
  }
  assert.throws(() => build(sheet("BUFFER m: Map\nLET y = (size m)", pure("Used", "RETURN n"))),
    { message: "m is a Map buffer. Use (item m key)." });
  assert.throws(() => build(sheet("BUFFER m: Map\nLET y = m", "RECORD Item\nx: Int\nEND RECORD")),
    { message: "m is a Map buffer. Use (used m)." });
  assert.throws(() => build(sheet("BUFFER m: Map\nPUSHH m 1")), /WHILE, BUFFER, PUSH, POP, INSERT, REMOVE, RELEASE, RECEIVE/);
  assert.throws(() => build(sheet("WHILE TRUE\nPUSHH m 1\nEND WHILE")), /WHILE, PUSH/);
  const old = "Expected VAR, LET, SET, SORT, STORE, EMIT, IF, REPEAT, WHEN, GO, MARK or RETURN, found BAD.";
  for (const profile of [backrooms, standalone]) assert.throws(() => compile(sheet("BAD"), new Meter(profile)), { message: old });
  assert.throws(() => build(sheet("BAD", pure("f", "WHILE FALSE\nEND WHILE\nRETURN n"))), { message: old });
});

const buffers = `BUFFER left: List
BUFFER word: Text
BUFFER index: Map
PUSH Left 11
PUSH WORD 65
INSERT index (- 0 1) (+ (item left 0) (item word 0))
IF (contains INDEX -1)
  EMIT out (item index -1)
END IF
POP left
REMOVE index -1
RELEASE word
EMIT out (+ (used left) (+ (used index) (used word)))`;

test("buffer metadata and operands are indexed and expression order survives lowering", () => {
  const program = build(sheet(buffers));
  assert.deepEqual(program.buffers, [{ name: "left", kind: "List" }, { name: "word", kind: "Text" }, { name: "index", kind: "Map" }]);
  const { code } = program;
  assert.deepEqual(code.slice(0, 7).map(row => row.op), ["push", "push", "sub", "item", "item", "add", "insert"]);
  assert.deepEqual(code.slice(3, 5).map(row => row.b), [0, 1]);
  assert.deepEqual([code[6].a, code[6].b, code[6].c, code[6].name], [2, code[2].a, code[5].a, "index"]);
  assert.deepEqual(values(program), [76, 0]);
  const input = build(sheet("VAR x: Int, y: Int\nRECEIVE y\nEMIT out y"));
  assert.equal(input.dynamic, true);
  assert.deepEqual([input.code[0].op, input.code[0].a, input.code[0].name], ["receive", 1, "y"]);
  const order = sheet("BUFFER a: Map\nINSERT a (/ 1 0) (+ 2147483647 1)");
  assert.equal(execute(build(order), []).fault.code, "zero-divisor");
});

test("buffer names cannot match marks in earlier or later blocks, but jumps stay block-local", () => {
  const nested = "IF TRUE\nMARK buf\nEND IF";
  assert.throws(() => build(sheet(nested + "\nBUFFER Buf: List")), { code: "duplicate", line: 9 });
  assert.throws(() => build(sheet("BUFFER Buf: List\n" + nested)), { code: "duplicate", line: 8 });
  const branches = "IF TRUE\nGO TO done\nMARK done\nELSE\nMARK DONE\nEND IF";
  assert.deepEqual(values(build(sheet(branches + "\nBUFFER data: List\nEMIT out (used data)"))), [0]);
  assert.throws(() => build(sheet("BUFFER data: List\nGO TO done\n" + branches)), { code: "target" });
});

test("declarations, types and PURE visibility are checked before runtime", () => {
  for (const [code, body] of [
    ["name", "PUSH a 1\nBUFFER a: List"], ["name", "LET n = (used a)\nBUFFER a: List"],
    ["duplicate", "BUFFER a: Text\nBUFFER A: List"], ["duplicate", "BUFFER a: Map\nVAR A: Bool"],
    ["duplicate", "LET a = 1\nBUFFER A: Text"], ["duplicate", "BUFFER main: List"], ["duplicate", "BUFFER OUT: List"],
    ["duplicate", "BUFFER a: Map\nIF TRUE\nMARK A\nEND IF"],
    ["statement", "IF TRUE\nBUFFER a: Map\nEND IF"], ["statement", "WHILE FALSE\nBUFFER a: List\nEND WHILE"],
    ["target", "GO TO ok\nBUFFER a: List\nMARK ok"], ["TYPE", "BUFFER a: Bytes"],
    ["type", "BUFFER a: Map\nPUSH a 1"], ["type", "BUFFER a: Map\nPOP a"],
    ["type", "BUFFER a: List\nINSERT a 2 3"], ["type", "BUFFER a: Text\nREMOVE a 1"],
    ["type", "BUFFER a: List\nLET b = (contains a 0)"], ["type", "BUFFER a: Map\nEMIT out (contains a 0)"],
    ["type", "BUFFER a: Text\nPUSH a FALSE"], ["type", "BUFFER a: List\nEMIT out (item a (fixed 0))"],
    ["type", "BUFFER a: Map\nINSERT a TRUE 1"], ["type", "BUFFER a: Map\nINSERT a 0 TRUE"],
    ["type", "LET x = (used 0)"], ["arity", "LET x = (item a)"], ["arity", "LET x = (used a 0)"],
    ["assignment", "LET n = 1\nRECEIVE n"], ["type", "VAR n: Fixed\nRECEIVE n"], ["assignment", "RECEIVE n"],
  ]) assert.throws(() => build(sheet(body)), { code }, body);
  assert.throws(() => build(sheet("BUFFER p: Map", "", "P: Port<Int>")), { code: "duplicate" });
  for (const body of ["BUFFER x: List\nRETURN n", "PUSH x n\nRETURN n", "RECEIVE n\nRETURN n", "RETURN (used x)",
    "REQUIRES (contains x 1)\nRETURN n", "WHILE FALSE\nRELEASE x\nEND WHILE\nRETURN n"]) {
    assert.throws(() => build(sheet("BUFFER x: Map", pure("bad", body))), { code: "effect" }, body);
  }
  const loop = pure("f", "VAR x: Int\nWHILE (< x n)\nSET x = (+ x 1)\nEND WHILE\nRETURN x");
  assert.deepEqual(values(build(sheet("EMIT out (f 12)", loop))), [12]);
});

const library = `UNIT Math VERSION 1\nEXPORT countdown\n${count}\nEND UNIT Math`;
const client = body => sheet(body).replace("EXPORT main", "USE Math VERSION 1 ONLY countdown\nEXPORT main");
const programText = client(`BUFFER data: List
VAR n: Int
RECEIVE n
WHILE (> n 0)
  PUSH data (countdown n)
  SET n = (- n 1)
END WHILE
EMIT out (used data)`);

test("compiler copies buffers, rechecks dependent edits and repositions recursive library calls", () => {
  const driver = createCompiler(standalone);
  const cached = (source, lib) => driver.compile(source, new Meter(standalone), lib);
  const original = cached(programText, library);
  original.buffers[0].name = "broken";
  original.code[0].stops.length = 0;
  original.code.at(-1).at.column = 0;
  original.dynamic = false;
  const call = client("EMIT out (countdown 3)");
  const finite = library.replace("(+ 1 (countdown (- n 1)))", "n");
  for (const [source, lib] of [[programText, library], [programText.replace("List", "Text"), library],
    [call, library], [call, finite], [call, library], [call, "\n" + library], [programText, library]]) {
    const cold = compile(source, new Meter(standalone), lib);
    assert.deepEqual(cached(source, lib), cold);
    assert.equal(cold.dynamic, lib === finite ? undefined : true);
  }
  const broken = "\n" + library.replace("(- n 1)", "FALSE");
  for (const compileText of [compile, driver.compile, driver.compile]) {
    assert.throws(() => compileText(call, new Meter(standalone), broken), { code: "type", line: 10, column: 24, library: true });
  }
  assert.deepEqual(driver.graph(), []);
  assert.ok(driver.stats().checkHits && driver.stats().generateHits);
  const program = cached(client("EMIT out (countdown -1)"), "\n" + library);
  const { fault, stack } = execute(program, []);
  assert.deepEqual([fault.code, fault.library, fault.line, fault.column], ["requires", true, 5, 10]);
  assert.deepEqual(stack, [{ name: "main", line: 7 }, { name: "countdown", line: 5, library: true }]);
});

test("compiler limits cover buffer names, branch rows and nested loops", () => {
  const pair = sheet("BUFFER a: List\nBUFFER b: Map");
  assert.equal(build(pair, { registers: 2 }).buffers.length, 2);
  assert.throws(() => build(pair, { registers: 1 }), { code: "registers" });
  assert.throws(() => build(sheet("BUFFER a: Text\nVAR b: Int"), { registers: 1 }), { code: "registers" });
  const loop = sheet("WHILE FALSE\nWHILE FALSE\nEND WHILE\nEND WHILE");
  assert.equal(build(loop, { rows: 7, loops: 2 }).code.length, 7);
  assert.throws(() => build(loop, { rows: 6 }), { code: "code-limit" });
  assert.throws(() => build(loop, { loops: 1 }), { code: "repeat" });
  assert.throws(() => build(sheet("WHILE TRUE\n".repeat(40) + "END WHILE\n".repeat(40))), { code: "depth" });
});

test("every compile and node allowance matches cold, checked and generated cache paths", () => {
  const exact = new Meter(standalone);
  compile(programText, exact, library);
  const profile = createProfile("standalone", { compile: exact.work, nodes: exact.nodes });
  const driver = createCompiler(profile);
  function result(build, key, used) {
    const meter = Object.assign(new Meter(profile), { [key]: used });
    try {
      return { program: build(programText, meter, library), ...meter };
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      return { failure: report(error), ...meter };
    }
  }
  for (const key of ["work", "nodes"]) {
    for (let n = 0; n <= exact[key]; n++) {
      assert.deepEqual(result(driver.compile, key, n), result(compile, key, n), key + " " + n);
    }
  }
});
