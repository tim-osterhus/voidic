import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backrooms, compile, copyInputs, createCompiler, createProfile, createTape, execute, LedgerError, limits,
  Meter, openTape, report, run, runWithInputs, standalone,
} from "voidic";
import { requiredEffects } from "voidic/ledger/effects";
import { parse } from "voidic/ledger/front";
import { advance, boot, copy } from "voidic/ledger/machine";
import { rank } from "voidic/ledger/program";

const profile = overrides => createProfile("backrooms", overrides);
const items = (count, make, sep = "\n") => Array.from({ length: count }, (_, i) => make(i)).join(sep);
const emits = n => items(n, i => "EMIT out " + i);
function sheet(body = "", { uses = "", declarations = "", params = "", outputs = "out: Int", effects = "" } = {}) {
  return ["UNIT Main VERSION 1", uses, "EXPORT main", declarations, "ENTRY ROUTINE main(" + params + ")",
    "EFFECTS LOCAL" + effects, "YIELDS " + outputs, body, "RETURN", "END ROUTINE", "END UNIT Main"].filter(Boolean).join("\n");
}
const pure = i => "PURE ROUTINE f" + i + "(x: Int) -> Int\nRETURN (+ x 1)\nEND ROUTINE";
const unit = i => "UNIT U" + i + " VERSION 1\nEXPORT f" + i + "\n" + pure(i) + "\nEND UNIT U" + i;
const use = i => "USE U" + i + " VERSION 1 ONLY f" + i;
const client = sheet("EMIT out (f0 3)", { uses: use(0) });
const library = unit(0);
const sample = sheet("EMIT out (sum data)", { params: "data: Port<Int>" });

function build(source, target, driver = compile, lib = "", used = {}) {
  const meter = Object.assign(new Meter(target), used);
  try {
    return { program: driver(source, meter, lib), ...meter };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return { error: report(error), code: error.code, ...meter };
  }
}

test("v1 profiles snapshot host data, stay immutable and preserve the default public shape", () => {
  const raw = { input: 2 }, custom = profile(raw);
  raw.input = 9;
  assert.equal(custom.limits.input, 2);
  assert.equal(backrooms.limits, limits);
  assert.equal(backrooms.version, 1);
  assert.equal(standalone.version, 1);
  assert.deepEqual({ ...new Meter() }, { work: 0, nodes: 0 });
  assert.equal("profile" in compile(sample), false);
  assert.equal(compile(sample, new Meter(custom)).profile, custom);
  for (const p of [backrooms, standalone, custom]) {
    assert.ok(Object.isFrozen(p) && Object.isFrozen(p.limits));
    assert.throws(() => { p.limits.input++; }, TypeError);
    assert.throws(() => { p.target = "other"; }, TypeError);
    assert.throws(() => { new Meter(p).profile = backrooms; }, TypeError);
  }
  assert.throws(() => createProfile("other"), TypeError);
  for (const raw of [null, [], 1, "x", { typo: 1 }, { [Symbol()]: 1 }, { version: 2 }, { ["__proto__"]: 2 },
    Object.create({ input: 2 }), { get input() { throw new Error("unexpected getter"); } }]) {
    assert.throws(() => profile(raw), /Expected|Unknown/);
  }
  for (const fake of [null, { ...custom }, { ...custom, version: 2 }, Object.create(custom)]) {
    assert.throws(() => new Meter(fake), TypeError);
    assert.throws(() => createCompiler(fake), TypeError);
    assert.throws(() => run(sample, {}, "", fake), TypeError);
    assert.throws(() => execute({ ...compile(sample), profile: fake }, [[]]), TypeError);
  }
});

test("each v1 target permits only positive integer limits up to its own defaults", () => {
  for (const [key, stock] of Object.entries(limits)) {
    for (const preset of [backrooms, standalone]) {
      const max = preset === standalone && key !== "depth" ? 4 * stock : stock;
      assert.equal(preset.limits[key], max);
      const make = value => createProfile(preset.target, { [key]: value });
      for (const value of [1, max - 1, max]) assert.equal(make(value).limits[key], value);
      for (const value of [0, -1, 1.5, NaN, Infinity, max + 1, Number.MAX_SAFE_INTEGER, null, undefined, true, "1"]) {
        assert.throws(() => make(value), { name: "RangeError", message: `Expected ${key} between 1 and ${max}.` });
      }
    }
  }
});

test("the standalone target has ordinary port names, with the same declaration grammar and work", () => {
  const source = sheet("EMIT probe (sum readings)", {
    params: "readings: Port<Int>", outputs: "probe: Int", effects: " USING NONE",
  });
  const entry = parse(source, new Meter())[0].routines[0];
  assert.deepEqual(requiredEffects(entry), ["SENSORS", "NETWORK"]);
  assert.deepEqual(requiredEffects(entry, standalone), []);
  const data = { readings: [7, 8] };
  assert.match(run(source, data).lines[0], /E_EFFECT .*probe needs NETWORK/);
  assert.deepEqual(run(source, data, "", standalone).lines, ["probe: 15"]);
  const portable = source.replace("NONE", "SENSORS, NETWORK");
  assert.deepEqual(run(portable, data, "", standalone), run(portable, data));
  for (const text of ["UNKNOWN", "CLOCK, CLOCK"]) {
    assert.match(run(source.replace("NONE", text), data, "", standalone).lines[0], /E_(EFFECT|DUPLICATE)/);
  }
});

test("profiles cannot leak across a compiler, a raw parse cache or a custom debugger build", () => {
  const normal = profile({ depth: 5 }), strict = profile({ depth: 4 });
  const source = sheet("EMIT out (+ 1 2)");
  const compiler = createCompiler(normal);
  const program = compiler.compile(source);
  assert.throws(() => compiler.compile(source, new Meter(strict)), /profiles differ/);
  assert.throws(() => compiler.compile(source, new Meter(profile({ depth: 5 }))), /profiles differ/);
  const cache = { syntax: new Map(), stats: { parsed: 0, parseHits: 0 } };
  parse(source, new Meter(normal), undefined, cache);
  assert.throws(() => parse(source, new Meter(strict), undefined, cache), { code: "depth" });
  assert.throws(() => openTape(source, {}, "", () => program, strict), /profiles differ/);
  assert.throws(() => openTape(source, {}, "", () => program), /profiles differ/);
  assert.throws(() => openTape(source, {}, "", () => compile(source), strict), /profiles differ/);
  assert.deepEqual(openTape(source, {}, "", () => program, normal).tape.run().output, ["out: 3"]);
  assert.equal(build(source, strict).code, "depth");
  program.code[0].op = "halt";
  assert.deepEqual(compiler.compile(source), compile(source, new Meter(normal)));
});

test("compiler boundaries below, at and above each host limit agree on fresh and repeated builds", () => {
  const columns = (n, type) => items(n, i => "x" + i + ": " + type, ", ");
  const scratch = n => "SCRATCH " + n;
  const text = { outputs: "out: Bytes" };
  const source = sheet("! 🚀\nEMIT out 1");
  const cases = [
    ["source", source.length + 1, n => source.padEnd(n), "input-limit"],
    ["units", 2, n => items(n - 1, unit) + "\n" + sheet("", { uses: items(n - 1, use) }), "inputs"],
    ["uses", 2, n => sheet("", { uses: items(n, use) }), "dependency-limit", items(3, unit)],
    ["depth", 6, n => sheet("EMIT out " + "(+ 1 ".repeat(n - 4) + "1" + ")".repeat(n - 4)), "depth"],
    ["rows", 3, n => sheet(emits(n - 1)), "code-limit"],
    ["pures", 2, n => sheet("", { declarations: items(n, pure) }), "routines"],
    ["params", 2, n => sheet("", { params: columns(n, "Port<Int>") }), "interface"],
    ["params", 2, n => sheet("", { declarations: pure(0).replace("x: Int", columns(n, "Int")).replace("+ x ", "+ x0 ") }), "signature"],
    ["yields", 2, n => sheet("", { outputs: columns(n, "Int") }), "interface"],
    ["registers", 2, n => sheet("VAR " + columns(n, "Bool")), "registers"],
    ["scratch", 2, n => sheet(scratch(n)), "interface"],
    ["loops", 2, n => sheet("REPEAT 1 LIMIT 1\n".repeat(n) + "END REPEAT\n".repeat(n)), "repeat"],
    ["repeat", 2, n => sheet("REPEAT 1 LIMIT " + n + "\nEND REPEAT"), "repeat"],
    ["records", 2, n => sheet("", { declarations: items(n, i => "RECORD R" + i + "\nx: Bool\nEND RECORD") }), "records"],
    ["fields", 2, n => sheet("", { declarations: "RECORD R\n" + columns(n, "Int") + "\nEND RECORD" }), "records"],
    ["list", 2, n => sheet("VAR data: Int[" + n + "]"), "type"],
    ["text", 2, n => sheet("VAR word: Bytes[" + n + "]"), "type"],
    ["text", 2, n => sheet('EMIT out "' + "x".repeat(n) + '"', text), "text-limit"],
    ["memory", 5, n => sheet("VAR data: Bool[" + n + "]"), "memory"],
    ["memory", 5, n => sheet("", { declarations: "RECORD R\na: Bool[" + n + "]\nEND RECORD" }), "memory"],
  ];
  for (const [key, bound, make, error, lib] of cases) {
    const target = profile({ [key]: bound });
    const compiler = createCompiler(target);
    for (const n of [bound - 1, bound, bound + 1]) {
      const source = make(n);
      const clean = build(source, target, compile, lib);
      assert.equal(clean.code, n > bound ? error : undefined, key + " " + n + " " + clean.error);
      for (let i = 0; i < 2; i++) assert.deepEqual(build(source, target, compiler.compile, lib), clean, key);
    }
  }
});

test("library length and UTF-16 source positions stay distinct from encoded file bytes", () => {
  const bound = Math.max(library.length, client.length) + 10;
  const target = profile({ source: bound }), compiler = createCompiler(target);
  for (const n of [bound - 1, bound, bound + 1]) {
    const installed = (library + "\n! 🚀").padEnd(n);
    assert.ok(new TextEncoder().encode(installed).length > n);
    const result = build(client, target, compiler.compile, installed);
    assert.equal(result.code, n > bound ? "input-limit" : undefined);
    if (n > bound) {
      assert.match(result.error, /Library line 1:1/);
      assert.deepEqual(openTape(client, {}, installed, undefined, target), { error: result.error });
    }
  }
});

test("every remaining work and node allowance gives the same charge and first refusal on warm hits", () => {
  const exact = build(client, backrooms, compile, library);
  const target = profile({ compile: exact.work + 1, nodes: exact.nodes + 1, units: 1 });
  const compiler = createCompiler(target);
  for (const key of ["work", "nodes"]) {
    for (let used = 0; used <= exact[key] + 1; used++) {
      const initial = { [key]: used };
      const clean = build(client, target, compile, library, initial);
      const warm = build(client, target, compiler.compile, library, initial);
      assert.deepEqual(warm, clean, key + " already spent " + used);
      assert.equal(warm.code, used < 2 ? undefined : key === "work" ? "work-limit" : "node-limit");
    }
  }
  const { parseHits, checkHits, generateHits } = compiler.stats();
  assert.ok(parseHits > 0 && checkHits > 0 && generateHits > 0);
});

test("per-port bounds, static rank and actual debugger cost follow the host, even above legacy size", () => {
  for (const p of [profile({ input: 2 }), createProfile("standalone", { input: limits.input + 2 })]) {
    const { input } = p.limits, program = compile(sample, new Meter(p));
    assert.equal(program.worst, rank(program.code, program.refs, undefined, p));
    assert.equal(program.worst - compile(sample).worst, input - limits.input);
    for (const n of [input - 1, input, input + 1]) {
      const values = Array(n).fill(1);
      const result = run(sample, { DATA: values }, "", p);
      assert.equal(result.ok, n <= input);
      assert.deepEqual(runWithInputs(sample, code => copyInputs(code, () => ({ values }), ""), "", p), result);
      const opened = openTape(sample, { data: values }, "", undefined, p);
      if (n > input) {
        assert.match(result.lines[0], /E_ARGUMENT/);
        assert.equal(opened.error, result.lines[0]);
        continue;
      }
      const { tape } = opened;
      assert.equal(tape.worst, program.worst - input + n);
      assert.equal(tape.bytes - createTape(program, [[]]).bytes, 4 * n);
      values.length = 0;
      assert.deepEqual(tape.run().output, ["out: " + n]);
    }
  }
  const values = [1, 2];
  values[Symbol.iterator] = function* () { yield* [99, 98, 97]; };
  assert.deepEqual(run(sample, { data: values }, "", profile({ input: 2 })).lines, ["out: 3"]);
});

test("work, output, slice and text limits remain in force after pauses and independent restores", () => {
  const bytes = { outputs: "out: Bytes" };
  for (const [key, bound, make, fault] of [
    ["steps", 3, n => sheet(emits(n - 1)), "work-limit"],
    ["output", 2, n => sheet(emits(n)), "output-limit"],
    ["slice", 2, n => sheet("SCRATCH 3\nEMIT out (slice 0 " + n + ")", bytes), "span"],
    ["text", 2, n => sheet('EMIT out (join "a" "' + "b".repeat(n - 1) + '")', bytes), "text-limit"],
  ]) {
    const p = profile({ [key]: bound });
    for (const n of [bound - 1, bound, bound + 1]) {
      const source = make(n), program = compile(source, new Meter(p));
      const actual = execute(program, []);
      assert.equal(actual.fault?.code, n > bound ? fault : undefined, key);
      const tape = createTape(program, []);
      if (key === "text") assert.equal(createTape(compile(source), []).bytes - tape.bytes, limits.text - bound);
      const paused = tape.run([tape.view().line]);
      assert.equal(paused.done, false);
      const restore = tape.checkpoint(), end = tape.run();
      assert.deepEqual(restore().view(), paused);
      assert.deepEqual(restore().run(), end);
      assert.deepEqual(restore().run(), end);
      assert.equal(end.steps, actual.steps);
      assert.deepEqual(end.events, actual.events);
      assert.equal(Boolean(end.error), n > bound);
      if (actual.fault && key !== "steps") assert.equal(end.error, report(actual.fault));
    }
  }
});

test("at exhaustion the batch reports the last admitted row and the debugger the first refused row", () => {
  const p = profile({ steps: 2 }), source = sheet(emits(2));
  const program = compile(source, new Meter(p)), state = boot(program);
  advance(program, [], state, [program.code[0]]);
  const saved = copy(state);
  assert.equal(saved.profile, p);
  advance(program, [], saved, [program.code[1]]);
  assert.throws(() => advance(program, [], saved, [program.code[2]]), { code: "work-limit" });
  const batch = execute(program, []);
  const tape = createTape(program, []);
  assert.equal(tape.step().steps, 1);
  const restore = tape.checkpoint(), end = tape.run();
  assert.deepEqual(restore().run(), end);
  assert.equal(batch.steps, 2);
  assert.equal(end.steps, 2);
  assert.equal(batch.line, 7); // Last admitted EMIT.
  assert.equal(end.line, 8); // First refused RETURN.
  assert.equal(batch.fault.line, batch.line);
  assert.match(end.error, /E_WORK_LIMIT .*Line 8 /);
  const sum = compile(sample, new Meter(p));
  const incomplete = execute(sum, [[1, 2, 3]]);
  const interrupted = createTape(sum, [[1, 2, 3]]).run();
  assert.equal(incomplete.steps, interrupted.steps);
  assert.equal(interrupted.error, report(incomplete.fault));
});

test("trace head and tail retain the correct rows below, at and above the combined capacity", () => {
  for (const [traceHead, traceTail] of [[1, 2], [2, 1], [2, 3]]) {
    const p = profile({ traceHead, traceTail });
    const total = traceHead + traceTail;
    for (const count of [total - 1, total, total + 1, total * 3]) {
      const source = sheet(emits(count - 1));
      const full = execute(compile(source), []).trace;
      const expected = count <= total ? full : [
        ...full.slice(0, traceHead), "… " + (count - total) + " steps not kept …", ...full.slice(-traceTail),
      ];
      assert.deepEqual(execute(compile(source, new Meter(p)), []).trace, expected);
    }
  }
});

test("larger sheets still refuse deep paths and unsafe products through located errors", () => {
  const source = sheet("VAR a: Int\nSET a" + ".x".repeat(12000) + " = 1");
  assert.equal(build(source, standalone).code, "depth");
  const loops = "REPEAT 1 LIMIT " + standalone.limits.repeat + "\n";
  assert.equal(build(sheet(loops.repeat(4) + "END REPEAT\n".repeat(4)), standalone).code, "rank-overflow");
  const maximum = sheet("VAR data: Int[2048], word: Bytes[512]\nEMIT out (sum data)");
  const result = build(maximum, standalone);
  assert.equal(result.program.memory, 2048 * 4 + 512 + 2);
  assert.deepEqual(execute(result.program, []).events, [{ tag: "out", value: 0 }]);
});
