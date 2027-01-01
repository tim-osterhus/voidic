import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { perform } from "../cli/engine.mjs";
import { backrooms, compile, createTape, Meter, standalone } from "../index.ts";

const example = name => readFileSync(new URL(`../examples/${name}`, import.meta.url), "utf8");
const route = { filename: "route.vic", text: example("route.vic"), input: example("trip.json") };
const bad = example("bad-trip.json");
const summary = {
  filename: "summary.void", text: example("summary.void"), library: example("units.void"), libraryName: "units.void",
  input: '{"readings":[1700,3300],"flags":[1,0]}',
};
const neverRead = () => assert.fail("unexpected input read");
const sheet = (body, ports = "") => [
  "UNIT Test VERSION 1", "EXPORT main", `ENTRY ROUTINE main(${ports})`, "EFFECTS LOCAL USING NONE",
  "YIELDS out: Int", body, "RETURN", "END ROUTINE", "END UNIT Test",
].join("\n");
const call = (command, changes) => perform({ ...route, command, ...changes });
function refuse(result, pattern) {
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^voidic: /);
  assert.match(result.stderr, pattern);
  assert.ok(result.stderr.endsWith("\n"));
  assert.ok(!("artifact" in result));
}

test("only a compiled job with declared ports requests data, and host I/O errors propagate", () => {
  for (const command of ["check", "build"]) {
    assert.equal(call(command, { input: neverRead }).status, 0);
  }
  for (const command of ["run", "debug"]) {
    assert.equal(call(command, { text: sheet("EMIT out 42"), input: neverRead }).status, 0);
    refuse(call(command, { text: sheet("EMIT out missing"), input: neverRead }), /E_NAME.*\nroute.vic:6:10\n  EMIT out missing/);
    const io = new Error("pipe failed");
    assert.throws(() => call(command, { input: () => { throw io; } }), error => error === io);
  }
  assert.deepEqual(call("run", { text: sheet(""), input: neverRead }), { status: 0, stdout: "", stderr: "" });
  assert.deepEqual(call("run", { text: "\uFEFF" + route.text, input: () => "\uFEFF" + route.input }),
    { status: 0, stdout: "speed: 2\nspeed: 3\n", stderr: "" });
});

test("run and debug validate JSON, named Int and Byte ports and missing readings separately", () => {
  for (const command of ["run", "debug"]) {
    for (const input of ["null", "[]", "false", "{"]) refuse(call(command, { input }), /E_INPUT/);
    for (const input of [undefined, "", '{"distances":[]}']) refuse(call(command, { input }), /E_PORT.*\nroute.vic:4:1/);
    refuse(call(command, { input: '{"distances":[1],"minutes":[]}' }), /E_BOUNDS.*minutes\[0\]/);
    for (const value of [2147483648, -2147483649, 0.5, null, "1", true]) {
      refuse(call(command, { input: JSON.stringify({ distances: [value] }) }), /E_ARGUMENT.*distances\[0\].*Port<Int>/);
    }
    refuse(call(command, { ...summary, input: '{"readings":[],"flags":[0,256]}' }), /E_ARGUMENT.*flags\[1\].*Port<Byte>/);
    const input = JSON.stringify({ distances: Array(513).fill(0), minutes: [] });
    refuse(call(command, { profile: "manila", input }), /E_ARGUMENT.*at most 512/);
  }
  assert.equal(call("run", { input: '{"distances":[0],"DISTANCES":[7],"MINUTES":[1]}' }).stdout, "speed: 7\n");
});

test("debugger stops on statements, steps to the second row and diagnoses the real VM fault", () => {
  const debug = options => call("debug", { input: bad, ...options });
  assert.match(debug({ steps: 0 }).stdout, /paused.*0 W\nroute.vic:8/);
  assert.match(debug({ breakLine: 9 }).stdout, /paused.*2 W\nroute.vic:9[\s\S]*row = 0/);
  const paused = debug({ breakLine: 9, steps: 2 });
  assert.equal(paused.status, 0);
  assert.match(paused.stdout, /paused.*8 W\nroute.vic:9[\s\S]*row = 1\nspeed: 2\n$/);
  const fault = debug();
  assert.deepEqual(debug({ breakLine: 9, steps: 3 }), fault);
  refuse(fault, /E_ZERO_DIVISOR.*Line 9/);
  assert.match(fault.stdout, /fault.*11 W\nroute.vic:9\n  EMIT speed.*\nlocals: row = 1/);
  const batch = call("run", { input: bad });
  refuse(batch, /E_ZERO_DIVISOR.*11 W.*\nroute.vic:9/);
  assert.equal(batch.stdout, "");
  assert.match(call("debug").stdout, /finished.*15 W\nroute.vic:12[\s\S]*speed: 2\nspeed: 3\n$/);
});

test("library errors retain the library source and runtime caller across legacy inputs and tapes", () => {
  refuse(call("check", { text: summary.text }), /E_IMPORT.*--library FILE/);
  const wrongVersion = call("check", { ...summary, library: summary.library.replace("VERSION 1", "VERSION 2") });
  refuse(wrongVersion, /E_IMPORT.*VERSION 2/);
  assert.doesNotMatch(wrongVersion.stderr, /--library/);
  assert.equal(call("run", summary).stdout, "sample count: 2\nwhole units: 5\nflag total: 1\n");
  const missing = { ...summary, library: summary.library.replace("1000", "missing") };
  refuse(call("check", missing), /E_NAME.*Library line 6:25.*\nunits.void:6:25\n  RETURN/);
  const fault = { ...summary, library: summary.library.replace("1000", "0") };
  const batch = call("run", fault);
  refuse(batch, /E_ZERO_DIVISOR.*\nunits.void:6\n  RETURN .*\nCalled from summary.void:9/);
  const tape = call("build", fault).artifact;
  assert.ok(!tape.includes("units.void"));
  const debug = call("debug", { filename: "moved.vit", text: tape, input: fault.input });
  refuse(debug, /E_ZERO_DIVISOR.*\nmoved.vit#library:6/);
  assert.match(debug.stdout, /moved.vit:9/);
});

test("station checks and builds use full ports, execution uses actual lengths, and no station storage is granted", () => {
  const program = compile(route.text, new Meter(backrooms));
  const tape = createTape(program, program.inputs.map(() => Array(backrooms.limits.input).fill(0)));
  for (const command of ["check", "build"]) {
    const acceptance = call(command, { profile: "manila", input: neverRead });
    assert.equal(acceptance.status, 0);
    assert.ok(acceptance.stdout.includes(`${program.work} W to compile, ${tape.bytes} bytes RAM, at most ${tape.worst} W (assuming 512 values per port)`));
    refuse(call(command, { profile: "reception", input: neverRead }), /E_RAM.*4156.*assuming 512.*\nFirst instruction at route.vic:8/);
  }
  for (const command of ["run", "debug"]) {
    assert.equal(call(command, { profile: "reception", text: route.text.padEnd(9000) }).status, 0);
    const input = JSON.stringify({ distances: Array(512).fill(0), minutes: [] });
    refuse(call(command, { profile: "reception", input }), /E_RAM.*2108/);
  }
  const sensitive = sheet("EMIT out (sum readings)", "readings: Port<Int>");
  assert.equal(call("check", { text: sensitive }).status, 0);
  refuse(call("check", { text: sensitive, profile: "intake" }), /E_EFFECT.*NETWORK/);
});

test("station admission includes the hardware boundary and refuses one step over before executing", () => {
  const at = sheet("REPEAT 1 LIMIT 4094\nEND REPEAT");
  const ram = sheet("VAR data: Int[511]");
  const sum = sheet("REPEAT 1 LIMIT 8\nEMIT out (sum data)\nEND REPEAT", "data: Port<Byte>");
  for (const command of ["run", "debug", "check", "build"]) {
    const reception = text => call(command, { profile: "reception", text, input: neverRead });
    assert.equal(reception(at).status, 0);
    assert.equal(reception(ram).status, 0);
    refuse(reception(at.replace("4094", "4095")), /E_BUDGET.*4096 W.*4097 W/);
    refuse(reception(ram.replace("511", "512")), /E_RAM.*2048 bytes.*2052 bytes/);
    if (command === "run" || command === "debug") {
      const job = n => call(command, { profile: "reception", text: sum, input: JSON.stringify({ data: Array(n).fill(1) }) });
      assert.equal(job(507).status, 0);
      refuse(job(508), /E_BUDGET.*4098 W/);
    } else {
      refuse(reception(sum), /E_BUDGET.*4130 W.*assuming 512/);
    }
  }
});

test("standalone warns above the VM limit and preserves batch and debugger fault locations", () => {
  const text = sheet("REPEAT 32768 LIMIT 32768\nREPEAT 30 LIMIT 30\nEND REPEAT\nEND REPEAT");
  const exact = sheet("REPEAT 32767 LIMIT 32767\nREPEAT 30 LIMIT 30\nEND REPEAT\nEND REPEAT\nREPEAT 1 LIMIT 29\nEND REPEAT");
  for (const command of ["check", "build"]) {
    const atLimit = call(command, { text: exact });
    assert.ok(atLimit.stdout.includes(`at most ${standalone.limits.steps} W`));
    assert.doesNotMatch(atLimit.stdout, /warning/);
    const over = call(command, { text });
    assert.equal(over.status, 0);
    assert.equal(over.stderr, "");
    assert.ok(over.stdout.includes(`standalone limit of ${standalone.limits.steps} W`));
    assert.match(over.stdout, /warning.*may stop with E_WORK_LIMIT/);
    if (command === "build") assert.ok(over.artifact);
  }
  const batch = call("run", { text });
  const debug = call("debug", { text });
  refuse(batch, /E_WORK_LIMIT.*Line 7/);
  refuse(debug, /E_WORK_LIMIT.*Line 6/);
  for (const result of [batch.stderr, debug.stdout]) assert.ok(result.includes(`${standalone.limits.steps} W`));
});

test("Voidtape carries indexed rows, target and runtime. Loading uses no recorded path", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  refuse(call("check", { text: sheet("GO TO missing") }), /E_TARGET.*MARK missing/);
  for (const profile of ["standalone", "manila", "intake"]) {
    const { artifact } = call("build", { profile, filename: "private/path/route.vic" });
    assert.ok(artifact.endsWith("\n") && !artifact.includes("private/path"));
    assert.equal(call("build", { profile }).artifact, artifact);
    const saved = JSON.parse(artifact);
    assert.equal(saved.target, profile);
    assert.equal(saved.runtime.name, "Voidic indexed VM");
    assert.equal(saved.runtime.version, version);
    assert.deepEqual(saved.program.code, compile(route.text).code);
    const moved = { text: artifact, filename: ".\\Other Folder\\moved.ViT" };
    assert.deepEqual(call("run", moved), call("run", { profile }));
    assert.match(call("check", moved).stdout, new RegExp("for " + profile));
    assert.ok(call("debug", moved).stdout.includes(moved.filename + ":12"));
    refuse(call("run", { ...moved, input: neverRead, profile: profile === "manila" ? "standalone" : "manila" }), /E_PROFILE.*--input.*--save/);
    refuse(call("run", { ...moved, input: neverRead, library: "" }), /E_VOIDTAPE/);
  }
});

test("altered instructions, costs, metadata and unexpected serialized state never reach input or execution", () => {
  const { artifact } = call("build", { profile: "manila" });
  const load = text => call("run", { filename: "route.vit", text, input: neverRead });
  for (const edit of [
    saved => { saved.program.code[0].op = "halt"; },
    saved => { saved.program.code[2].stops[0]++; },
    saved => { saved.program.worst--; },
    saved => { saved.runtime.profile.limits.steps++; },
    saved => { saved.runtime.station.ram++; },
    saved => { saved.runtime.version = "99"; },
    saved => { saved.target = "intake"; },
    saved => { saved.source = saved.source.replace("LIMIT 8", "LIMIT 9"); },
    saved => { saved.input = "untrusted.json"; },
  ]) {
    const saved = JSON.parse(artifact);
    edit(saved);
    refuse(load(JSON.stringify(saved)), /E_VOIDTAPE/);
  }
  for (const text of ["", "null", "{}", artifact.replace('"program":', '"program":' + "[".repeat(20000) + "]".repeat(20000) + ',"extra":')]) {
    refuse(load(text), /E_VOIDTAPE/);
  }
  refuse(load(artifact.replace('"manila"', '"__proto__"')), /E_PROFILE/);
});
