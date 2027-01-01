import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compile, copyInputs, createCompiler, execute, limits, Meter, openTape, print, run } from "voidic";
import { compile as compileSubpath } from "voidic/ledger/compile";
import { execute as executeSubpath } from "voidic/ledger/machine.ts";

const sheet = readFileSync(new URL("../examples/summary.void", import.meta.url), "utf8");
const library = readFileSync(new URL("../examples/units.void", import.meta.url), "utf8");
const inputs = { readings: [1250, 750, 3000], flags: [0, 1, 1] };
const output = ["sample count: 3", "whole units: 5", "flag total: 2"];

test("runs a sheet with a library and accepts named Int and Byte inputs", () => {
  assert.equal(compileSubpath, compile);
  assert.equal(executeSubpath, execute);
  const result = run(sheet, { READINGS: inputs.readings, Flags: inputs.flags }, library);
  assert.equal(result.ok, true, result.lines.join("\n"));
  assert.deepEqual(result.lines, output);

  const meter = new Meter();
  const program = compile(sheet, meter, library);
  const values = copyInputs(program, name => ({ values: inputs[name] }), "Use the declared names.");
  const execution = execute(program, values);
  assert.equal(execution.fault, undefined);
  assert.deepEqual(execution.events.map(print), output);
  assert.equal(result.work, meter.work + execution.steps);

  const compiler = createCompiler();
  for (let attempt = 0; attempt < 2; attempt++) {
    const cachedMeter = new Meter();
    assert.deepEqual(compiler.compile(sheet, cachedMeter, library), program);
    assert.equal(cachedMeter.work, meter.work);
  }
});

test("reports missing and invalid named inputs at the declaration", () => {
  const cases = [
    [{ readings: inputs.readings }, /There is no input flags/],
    [{ ...inputs, flags: [256] }, /flags\[0\] does not fit Port<Byte>/],
    [{ ...inputs, readings: [1.5] }, /readings\[0\] does not fit Port<Int>/],
    [{ ...inputs, readings: Array(limits.input + 1).fill(0) }, /A run takes at most/],
  ];
  for (const [given, message] of cases) {
    const result = run(sheet, given, library);
    const opened = openTape(sheet, given, library);
    assert.equal(result.ok, false);
    assert.equal(result.line, 5);
    assert.match(result.lines[0], message);
    assert.deepEqual(opened, { error: result.lines[0], line: result.line });
  }
});

test("stops before a breakpoint and replays independent checkpoints", () => {
  const mutable = structuredClone(inputs);
  const { tape, error } = openTape(sheet, mutable, library);
  assert.ok(tape, error);
  mutable.flags[0] = 255;
  const paused = tape.run([10]);
  assert.equal(paused.line, 10);
  assert.equal(paused.done, false);
  assert.deepEqual(paused.output, output.slice(0, 2));

  const checkpoint = tape.checkpoint();
  const finished = tape.run();
  assert.equal(finished.done, true);
  assert.deepEqual(finished.output, output);
  assert.deepEqual(checkpoint().view(), paused);
  assert.deepEqual(checkpoint().run(), finished);
  assert.deepEqual(checkpoint().run(), finished);
});
