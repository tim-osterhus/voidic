import assert from "node:assert/strict";
import { test } from "node:test";
import { compile, createCompiler, createProfile, createSession, LedgerError, Meter, openTape, run, standalone } from "voidic";
import { parse } from "voidic/ledger/front";

const route = [
  "UNIT Routes VERSION 1",
  "EXPORT score",
  "PURE ROUTINE rate(base: Int) -> Int",
  "  LET changed = (+ base 2)",
  "  RETURN changed",
  "END ROUTINE",
  "PURE ROUTINE score(base: Int, turns: Int) -> Int",
  "  VAR total: Int",
  "  SET total = (rate base)",
  "  REPEAT turns LIMIT 4",
  "    IF (< total 10)",
  "      SET total = (+ total 3)",
  "    END IF",
  "  END REPEAT",
  "  RETURN total",
  "END ROUTINE",
  "END UNIT Routes",
].join("\n");

function sheet(expression, { uses = [], ports = "", effects = "", tag = "message" } = {}) {
  return [
    "UNIT Hello VERSION 1", ...uses, "EXPORT main", `ENTRY ROUTINE main(${ports})`,
    "  EFFECTS LOCAL" + effects, `  YIELDS ${tag}: Int`, `  EMIT ${tag} ${expression}`,
    "  RETURN", "END ROUTINE", "END UNIT Hello",
  ].join("\n");
}

test("PRINT uses the ordinary typed expression and keeps its comments, source positions and breakpoint", () => {
  const session = createSession();
  assert.equal(session.view().layout, "simple");
  assert.equal(session.view().draft, 'PRINT "Hello, world!"');
  assert.deepEqual(session.run().view.output, ["message: Hello, world!"]);

  for (const profile of [undefined, standalone]) {
    const draft = '! pilot\r\n  pRiNt (+ 2\r\n    3) ! result\r\n! keep';
    const editor = createSession({ source: draft, profile });
    const ast = parse(draft, new Meter(profile))[0].routines[0];
    assert.equal(ast.print, true);
    assert.deepEqual(ast.body[0].value.args[1], { line: 3, column: 5, kind: "int", value: 3 });
    assert.deepEqual(editor.view().requestedEffects, []);
    assert.deepEqual(editor.view().inputs, []);
    assert.deepEqual(editor.view().outputs, [{ name: "message", type: "Int" }]);
    editor.setLayout("full");
    const { source } = editor.view();
    assert.match(source, /YIELDS message: Int/);
    assert.ok(source.includes('! pilot\r\n  EMIT message (+ 2\r\n    3) ! result\r\n! keep'));
    assert.deepEqual(run(source, {}, "", profile).lines, run(draft, {}, "", profile).lines);
    editor.setBreakpoints([2]);
    assert.equal(editor.run().view.line, 2);
    assert.equal(editor.view().execution.view.steps, 0);
    const finished = editor.resume();
    assert.equal(finished.done, true);
    assert.deepEqual(finished.output, ["message: 5"]);
  }
  session.setLayout("full");
  assert.match(session.view().source, /YIELDS message: Bytes/);
  assert.deepEqual(run(session.view().source).lines, ["message: Hello, world!"]);

  const wrapped = createSession({ source: "PRINT (+ 1\n  (/ 2 0))", layout: "full" }).run().view;
  assert.equal(wrapped.line, 2);
  assert.match(wrapped.error, /E_ZERO_DIVISOR .*Line 2 .*Division by zero/);
});

test("Full maps authored PRINT lines while an older tape keeps its own source during edits", () => {
  const draft = "! pilot\r\nPRINT (+ 1\r\n  (/ 2 0)) ! result";
  const session = createSession({ source: draft });
  assert.equal(session.view().displayLineOffset, 0);
  session.setBreakpoints([2]);
  const paused = session.run().view;
  assert.equal(paused.line, 2);
  session.setLayout("full");
  const full = session.view();
  const lines = full.source.split("\r\n");
  assert.equal(full.displayLineOffset, 5);
  assert.equal(lines[full.displayLineOffset], "! pilot");
  assert.equal(lines[paused.line + full.displayLineOffset - 1], "EMIT message (+ 1");
  assert.equal(lines[3 + full.displayLineOffset - 1], "  (/ 2 0)) ! result");

  const halfway = draft.replace("0))", "0)");
  session.edit(halfway);
  const editing = session.view();
  assert.equal(editing.source, halfway);
  assert.equal(editing.displayLineOffset, 0);
  assert.equal(editing.diagnostic.code, "SYNTAX");
  assert.deepEqual(editing.execution, full.execution);
  session.undo();
  assert.equal(session.view().source, full.source);
  assert.equal(session.view().displayLineOffset, full.displayLineOffset);
  session.redo();
  assert.deepEqual(session.view(), editing);

  const fault = session.step();
  assert.equal(fault.line, 3);
  assert.match(fault.error, /E_ZERO_DIVISOR .*Line 3/);
  assert.deepEqual(session.view(), { ...editing, execution: { ...editing.execution, view: fault } });
});

test("shorthand and explicit sheets give typed errors at the written argument; scripts stay unambiguous", () => {
  const short = '! pilot\n  PRINT (+ 2 TRUE)';
  const explicit = sheet("(+ 2 TRUE)");
  for (const [source, line, column] of [[short, 2, 14], [explicit, 6, 21]]) {
    assert.throws(() => compile(source), error => error instanceof LedgerError && error.code === "type" &&
      error.line === line && error.column === column);
    const session = createSession({ source, layout: "full" });
    assert.equal(session.view().source, source);
    assert.equal(session.view().displayLineOffset, 0);
    assert.equal(session.view().diagnostic.code, "type");
    assert.equal(session.view().diagnostic.line, line);
    assert.match(session.run().error, /E_TYPE/);
  }
  for (const [source, code] of [["PRINT TRUE", "type"], ["PRINT (+ 1", "SYNTAX"],
    ["PRINT 2\nPRINT 3", "LINE"], ["PRINT 2 3", "LINE"], ["EMIT message 5", "SYNTAX"],
    ["READ ROUTES\nKEEP FRESH 0\nRANK SUPPORT\nPRINT 2", "SYNTAX"],
    ["READ PHOTOS\nFIND NUMBED MAN\nFORGET\nPRINT 0", "SYNTAX"],
    [sheet("5").replace("EMIT message 5", "PRINT 5"), "STATEMENT"]]) {
    assert.throws(() => compile(source), { name: "Error", code });
  }
  const legacy = sheet("(print 3)").replace("ENTRY ROUTINE", "PURE ROUTINE print(x: Int) -> Int\n  RETURN x\nEND ROUTINE\nENTRY ROUTINE");
  assert.deepEqual(run(legacy).lines, ["message: 3"]);
  assert.throws(() => parse("PRINT 4", new Meter(), true), { code: "SYNTAX", library: true });
  assert.throws(() => parse(sheet("3").replace("\n  RETURN", "\n  RETURN 3"), new Meter()), { code: "RETURN", line: 7 });
  assert.throws(() => parse(route.replace("RETURN total", "RETURN ! missing"), new Meter()), { code: "RETURN", line: 15 });
});

test("short limits, fresh and incremental builds agree and cached PRINT cannot swallow a trailing command", () => {
  const source = "! comment\nPRINT (+ 2 3)\n";
  const compiler = createCompiler();
  const meter = new Meter();
  const expected = compile(source, meter);
  for (const _ of [1, 2]) {
    const next = new Meter();
    assert.deepEqual(compiler.compile(source, next), expected);
    assert.deepEqual(next, meter);
  }
  assert.equal(compiler.stats().parseHits, 1);
  assert.equal(compiler.stats().generateHits, 1);
  assert.throws(() => compiler.compile(source + "PRINT 8"), { code: "LINE", line: 3 });
  assert.equal(compile(source, new Meter(createProfile("backrooms", { source: source.length }))).outputs[0].type, "Int");
  assert.throws(() => compile(source, new Meter(createProfile("backrooms", { source: source.length - 1 }))), { code: "input-limit" });
});

test("opening a library scorer, switching layout mid-edit and restoring a live pause preserve authoring state", () => {
  const explicit = sheet("(score 1 4)", { uses: ["USE Routes VERSION 1 ONLY score"] });
  const session = createSession({ library: route });
  session.edit("PRINT (+ 2 3)");
  session.edit(explicit);
  assert.deepEqual(session.view().uses, [{ name: "Routes", version: 1, only: ["score"] }]);
  const stops = [{ line: 9, library: true }];
  session.setBreakpoints(stops);
  stops[0].line = 2;
  const paused = session.run().view;
  assert.deepEqual(paused.stack, [{ name: "main", line: 7 }, { name: "score", line: 9, library: true }]);
  const restore = session.checkpoint();
  const broken = explicit.replace("(score 1 4)", "(score 1 ! editing");
  session.edit(broken);
  const inEdit = session.view();
  assert.equal(inEdit.diagnostic.code, "SYNTAX");
  assert.equal(inEdit.execution.source, explicit);
  session.setLayout("full");
  assert.deepEqual(session.view(), { ...inEdit, layout: "full" });
  session.setLayout("simple");
  assert.deepEqual(session.view(), inEdit);
  assert.ok("error" in session.run());
  assert.deepEqual(session.view().execution.view, paused);
  assert.deepEqual(session.stepIn().stack.map(frame => frame.name), ["main", "score", "rate"]);
  assert.deepEqual(session.stepOut().stack.map(frame => frame.name), ["main", "score"]);
  assert.deepEqual(session.resume().output, ["message: 12"]);
  assert.deepEqual(restore(), paused);
  assert.deepEqual(session.resume().output, ["message: 12"]);
  session.undo();
  assert.equal(session.view().draft, explicit);
  session.undo();
  assert.equal(session.view().draft, "PRINT (+ 2 3)");
  session.setLayout("full");
  assert.match(session.view().source, /EMIT message \(\+ 2 3\)/);
  session.redo();
  session.redo();
  assert.equal(session.view().source, broken);
  assert.deepEqual(session.view().breakpoints, [{ line: 9, library: true }]);
  assert.deepEqual(session.view().execution.view.output, ["message: 12"]);
});

test("declared services cannot grant host permissions and layout changes cannot affect a paused run", () => {
  const source = sheet("(sum readings)", { ports: "readings: Port<Int>", effects: " USING NETWORK", tag: "send" });
  const grants = [];
  const session = createSession({ source, permissions: grants });
  grants.push("NETWORK");
  assert.deepEqual(session.view().declaredEffects, ["NETWORK"]);
  assert.deepEqual(session.view().requestedEffects, ["NETWORK"]);
  assert.deepEqual(session.view().missingPermissions, ["NETWORK"]);
  assert.throws(() => session.view().permissions.push("NETWORK"), TypeError);
  session.setLayout("full");
  assert.match(session.run({ readings: [4, 5] }).error, /E_PERMISSION/);
  assert.equal(session.view().execution, undefined);
  assert.deepEqual(createSession({ source, profile: standalone }).run({ readings: [4, 5] }).view.output, ["send: 9"]);

  const allowed = createSession({ source, permissions: ["network"] });
  allowed.setBreakpoints([6]);
  assert.deepEqual(allowed.run({ readings: [4, 5] }).view, openTape(source, { readings: [4, 5] }).tape.run([6]));
  const before = allowed.view();
  allowed.setLayout("full");
  assert.deepEqual(allowed.view(), { ...before, layout: "full" });
  assert.equal(allowed.view().displayLineOffset, 0);
  assert.deepEqual(allowed.resume().output, ["send: 9"]);
});
