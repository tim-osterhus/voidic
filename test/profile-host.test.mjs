import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { backrooms, copyInputs, createCompiler, createProfile, Meter, openTape, run, runWithInputs, standalone } from "voidic";
import { createStationLimits, jobBudget, stationCapacity, stationLimits } from "voidic/stations";
import { stationLimits as explicitStationLimits } from "voidic/stations.ts";

const sheet = `UNIT Totals VERSION 1
EXPORT summarize
ENTRY ROUTINE summarize(readings: Port<Int>)
  EFFECTS LOCAL USING NETWORK
  YIELDS total: Int
  EMIT total (sum readings)
  RETURN
END ROUTINE
END UNIT Totals`;

const exampleSheet = readFileSync(new URL("../examples/summary.void", import.meta.url), "utf8");
const exampleLibrary = readFileSync(new URL("../examples/units.void", import.meta.url), "utf8");
const exampleInputs = { readings: [1250, 750, 3000], flags: [0, 1, 1] };

test("applies the v1 maximum for each target through the public profile factory", () => {
  const stock = backrooms.limits.steps;
  assert.equal(createProfile("backrooms", { steps: stock }).limits.steps, stock);
  assert.throws(() => createProfile("backrooms", { steps: stock + 1 }), RangeError);
  assert.equal(createProfile("standalone", { steps: stock + 1 }).limits.steps, stock + 1);
  assert.equal(createProfile("standalone", { steps: 4 * stock }).limits.steps, 4 * stock);
  assert.throws(() => createProfile("standalone", { steps: 4 * stock + 1 }), RangeError);
  assert.equal(standalone.limits.depth, backrooms.limits.depth);
  assert.throws(() => createProfile("standalone", { depth: backrooms.limits.depth + 1 }), RangeError);
});

test("reconstructs the example host's profile from saved configuration", () => {
  const overrides = { input: 3 };
  const profile = createProfile("standalone", overrides);
  const { version, target } = profile;
  const saved = JSON.parse(JSON.stringify({ version, target, overrides }));
  assert.equal(saved.version, standalone.version);
  assert.throws(() => run(exampleSheet, exampleInputs, exampleLibrary, structuredClone(profile)), TypeError);
  assert.throws(() => createProfile(saved.target, { ...saved.overrides, version: saved.version }), TypeError);

  const restored = createProfile(saved.target, saved.overrides);
  const compiler = createCompiler(restored);
  const build = (source, library) => compiler.compile(source, undefined, library);
  assert.throws(() => openTape(exampleSheet, exampleInputs, exampleLibrary, build, profile), /profiles differ/);

  const result = run(exampleSheet, exampleInputs, exampleLibrary, restored);
  assert.equal(result.ok, true);
  assert.deepEqual(result.lines, ["sample count: 3", "whole units: 5", "flag total: 2"]);
  const { tape } = openTape(exampleSheet, exampleInputs, exampleLibrary, build, restored);
  assert.deepEqual(tape.run().output, result.lines);
  const oversized = { ...exampleInputs, flags: [0, 1, 1, 0] };
  assert.match(run(exampleSheet, oversized, exampleLibrary, restored).lines[0], /A run takes at most 3/);
});

test("isolates host port limits across named inputs, host lookups and debugger builds", () => {
  const small = createProfile("backrooms", { input: 2 });
  const large = createProfile("backrooms", { input: 3 });
  const readings = [3, 4, 5];
  const inputs = { READINGS: [99], readings };
  const collect = program => copyInputs(program, () => ({ values: readings }), "Supply readings.");

  const refused = run(sheet, inputs, "", small);
  assert.equal(refused.ok, false);
  assert.match(refused.lines[0], /A run takes at most 2/);
  assert.deepEqual(runWithInputs(sheet, collect, "", small), refused);
  assert.deepEqual(openTape(sheet, inputs, "", undefined, small), { error: refused.lines[0], line: refused.line });

  const accepted = run(sheet, inputs, "", large);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.lines, ["total: 12"]);
  assert.deepEqual(runWithInputs(sheet, collect, "", large), accepted);
  assert.deepEqual(run(sheet, inputs), accepted);
  assert.deepEqual(run(sheet, inputs, "", small), refused);

  const compiler = createCompiler(large);
  const build = (source, library) => compiler.compile(source, new Meter(large), library);
  assert.throws(() => openTape(sheet, inputs, "", build, small), /Debugger and program profiles differ/);
  const { tape } = openTape(sheet, inputs, "", build, large);
  tape.run([6]);
  const restore = tape.checkpoint();
  readings[0] = 99;
  const finished = tape.run();
  assert.deepEqual(finished.output, accepted.lines);
  assert.deepEqual(restore().run(), finished);
});

test("checks service names for Backrooms and accepts ordinary names on standalone", () => {
  const inputs = { readings: [3, 4, 5] };
  const portable = run(sheet, inputs, "", backrooms);
  assert.equal(portable.ok, true);
  assert.deepEqual(run(sheet, inputs, "", standalone).lines, portable.lines);

  const undeclared = sheet.replace("USING NETWORK", "USING NONE");
  assert.match(run(undeclared, inputs, "", backrooms).lines[0], /E_EFFECT .*readings needs NETWORK/);
  assert.deepEqual(run(undeclared, inputs, "", standalone).lines, portable.lines);
  assert.deepEqual(run(sheet.replace(" USING NETWORK", ""), inputs).lines, portable.lines);
  const unknown = sheet.replace("NETWORK", "UNRECOGNIZED");
  assert.match(run(unknown, inputs, "", standalone).lines[0], /E_EFFECT/);
});

test("uses independent station settings to price one-shot and background admission", () => {
  assert.equal(explicitStationLimits, stationLimits);
  assert.deepEqual(["reception", "intake", "manila"].map(site => stationCapacity(site).ram), [2048, 8192, 65536]);
  const inputs = { readings: [3, 4, 5] };
  const { tape } = openTape(sheet, inputs);
  const rules = createStationLimits({
    stock: { reception: { ram: tape.bytes, budget: tape.worst } },
    background: tape.worst - 1,
    diskBytes: 512,
  });
  const reception = stationCapacity("reception", undefined, rules);
  assert.equal(reception.ram, tape.bytes);
  assert.equal(jobBudget(reception.budget, false, rules), tape.worst);
  assert.ok(jobBudget(reception.budget, true, rules) < tape.worst);
  for (const delta of [-1, 0, 1]) {
    const profile = createProfile("backrooms", { steps: tape.worst + delta });
    const { tape: limited } = openTape(sheet, inputs, "", undefined, profile);
    assert.equal(limited.worst, tape.worst);
    assert.equal(limited.bytes, reception.ram);
    const oneShot = Math.min(jobBudget(reception.budget, false, rules), profile.limits.steps);
    const background = Math.min(jobBudget(reception.budget, true, rules), profile.limits.steps);
    assert.equal(limited.worst <= oneShot, delta >= 0);
    assert.ok(limited.worst > background);
    assert.equal(run(sheet, inputs, "", profile).ok, delta >= 0);
  }
  assert.equal(stationCapacity("reception", "reception", rules).ram, reception.ram + rules.ramCard);
  assert.equal(stationCapacity("intake", "intake", rules).budget, rules.stock.intake.budget * rules.cpuFactor);
  assert.equal(jobBudget(stationCapacity("reception").budget, true), stationLimits.stock.reception.budget);
  assert.equal(jobBudget(stationCapacity("intake").budget, true), stationLimits.background);
  assert.equal(rules.diskBytes, 512);
  assert.equal(stationCapacity("reception").ram, 2048);
  assert.throws(() => createStationLimits({ background: stationLimits.background + 1 }), RangeError);
  assert.throws(() => createStationLimits({ stock: { reception: { ram: 0 } } }), RangeError);
});

test("keeps library diagnostics distinct from sheet locations", () => {
  const invalid = exampleLibrary.replace("(/ thousandths 1000)", "(/ undeclared 1000)");
  const compiled = run(exampleSheet, exampleInputs, invalid);
  assert.equal(compiled.ok, false);
  assert.equal(Object.hasOwn(compiled, "line"), false);
  assert.match(compiled.lines[0], /E_NAME .*Library line 6:13 /);
  assert.deepEqual(openTape(exampleSheet, exampleInputs, invalid), { error: compiled.lines[0] });

  const faulting = exampleLibrary.replace("(/ thousandths 1000)", "(/ thousandths 0)");
  const failed = run(exampleSheet, exampleInputs, faulting);
  assert.equal(failed.ok, false);
  assert.equal(failed.line, 9);
  assert.match(failed.lines.at(-1), /E_ZERO_DIVISOR .*Library line 6 /);
  const { tape } = openTape(exampleSheet, exampleInputs, faulting);
  assert.equal(tape.run([9]).done, false);
  const restore = tape.checkpoint();
  const stopped = tape.run();
  assert.equal(stopped.line, failed.line);
  assert.equal(stopped.error, failed.lines.at(-1));
  assert.deepEqual(restore().run(), stopped);
});
