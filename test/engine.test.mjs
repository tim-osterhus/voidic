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
const score = {
  filename: "score.vic", text: example("score.vic"), library: example("scoring.vic"), libraryName: "rules/scoring.vic",
  input: '{"ratings":[1000],"delays":[3]}',
};
const badScore = '{"ratings":[-1],"delays":[3]}';
const neverRead = () => assert.fail("unexpected input read");
const sheet = (body, ports = "") => [
  "UNIT Test VERSION 1", "EXPORT main", `ENTRY ROUTINE main(${ports})`, "EFFECTS LOCAL USING NONE",
  "YIELDS out: Int", body, "RETURN", "END ROUTINE", "END UNIT Test",
].join("\n");
const withRoutine = (body, routine) => sheet(body).replace("EXPORT main\n", `EXPORT main\n${routine}\n`);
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

test("debug enters nested library frames, preserves caller lines and steps back to the sheet", () => {
  const debug = options => call("debug", { ...score, ...options });
  const start = debug({ breakLine: 8, stepIn: 0 });
  assert.equal(start.status, 0);
  assert.match(start.stdout, /paused.*0 W[\s\S]*main at score\.vic:8/);
  assert.doesNotMatch(start.stdout, /at rules\/scoring\.vic/);
  const entered = debug({ breakLine: 8, stepIn: 4 });
  assert.equal(entered.status, 0);
  assert.match(entered.stdout, /main at score\.vic:8\n +EMIT score.*\n +route_score at rules\/scoring\.vic:16\n +SET total.*\n +weighted at rules\/scoring\.vic:5\n +REQUIRES \(>= quality 0\)\nlocals: quality = 1000/);
  const caller = debug({ breakLine: 8, stepIn: 4, stepOut: 1 });
  assert.equal(caller.status, 0);
  assert.match(caller.stdout, /route_score at rules\/scoring\.vic:17\n +LET penalty.*\nlocals: .*total = 0\.875/);
  assert.doesNotMatch(caller.stdout, /weighted at /);
  const expected = debug({ breakLine: 8, steps: 1 });
  assert.equal(expected.status, 0);
  assert.match(expected.stdout, /main at score\.vic:9\n +RETURN\nlocals: \(none\)\nscore: 0\.500\n$/);
  assert.deepEqual(debug({ breakLine: 8, stepIn: 4, stepOut: 2 }), expected);
  assert.deepEqual(debug({ breakLine: 16 }), debug());
  assert.deepEqual(debug({ stepOut: Number.MAX_SAFE_INTEGER }), debug());
  for (const flags of [{ stepIn: 0 }, { stepOut: 0 }]) {
    refuse(debug({ steps: 0, ...flags, input: neverRead }), /E_USAGE.*--steps/);
  }
});

test("framed run faults suppress previous output and debug keeps it with the library and caller locations", () => {
  const source = { ...score, input: badScore, text: score.text.replace("  EMIT score", '  EMIT score "earlier"\n  EMIT score') };
  const debug = call("debug", { ...source, stepIn: Number.MAX_SAFE_INTEGER });
  const batch = call("run", source);
  const trace = /main at score\.vic:9\n +EMIT score \(text .*\n +route_score at rules\/scoring\.vic:16\n +SET total.*\n +weighted at rules\/scoring\.vic:5:12\n +REQUIRES \(>= quality 0\)/;
  for (const fault of [batch, debug]) {
    refuse(fault, /E_REQUIRES.*Library line 5:12/);
    assert.match(fault.stderr, trace);
  }
  assert.equal(batch.stdout, "");
  assert.match(debug.stdout, /fault.* W\nrules\/scoring\.vic:5\n  REQUIRES.*\nlocals: quality = -1\nscore: earlier\n$/);
});

test("an inlined library fault names the expression and the sheet frame that called it", () => {
  const source = {
    filename: "mixed.vic",
    libraryName: "units.vic",
    input: neverRead,
    text: `UNIT Mixed VERSION 1
USE Units VERSION 1 ONLY quotient
EXPORT main
PURE ROUTINE divide(n: Int) -> Int
  LET divisor = n
  RETURN (quotient divisor)
END ROUTINE
ENTRY ROUTINE main()
  EFFECTS LOCAL USING NONE
  YIELDS out: Int
  EMIT out (divide 0)
  RETURN
END ROUTINE
END UNIT Mixed`,
    library: `UNIT Units VERSION 1
EXPORT quotient
PURE ROUTINE quotient(n: Int) -> Int
  RETURN (/ 1 n)
END ROUTINE
END UNIT Units`,
  };
  for (const command of ["run", "debug"]) {
    refuse(call(command, source), /E_ZERO_DIVISOR.*\nunits\.vic:4:10\n  RETURN \(\/ 1 n\)\nStack\n +main at mixed\.vic:11\n +EMIT out \(divide 0\)\n +divide at mixed\.vic:6\n +RETURN \(quotient divisor\)/);
  }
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

test("built frames retain canonical parameters, operands and positions, with no recorded library path", () => {
  const client = { ...score, filename: "compare.vic", text: example("compare.vic"), profile: "manila", input: neverRead };
  assert.equal(call("run", client).stdout, "first: 0.500\nsecond: 0.656\n");
  const { artifact } = call("build", client);
  assert.equal(call("build", { ...client, libraryName: "renamed.vic" }).artifact, artifact);
  assert.ok(!artifact.includes(score.libraryName));
  const moved = { filename: "relocated.vit", text: artifact, input: neverRead };
  assert.deepEqual(call("run", moved), call("run", client));
  const stopped = call("debug", { ...moved, breakLine: 8, stepIn: 4 });
  assert.match(stopped.stdout, /main at relocated\.vit:8[\s\S]*route_score at relocated\.vit#library:16[\s\S]*weighted at relocated\.vit#library:5/);

  const { artifact: withPorts } = call("build", score);
  for (const edit of [
    saved => { saved.program.routines[0].params++; },
    saved => { saved.program.routines[0].start++; },
    saved => { delete saved.program.routines[0].library; },
    saved => { saved.program.routines[0].locals[0].from++; },
    saved => { saved.program.args[0][0]++; },
    saved => { saved.program.code.find(row => row.op === "call").b++; },
    saved => { saved.program.code.find(row => row.at?.library).at.column++; },
    saved => { saved.runtime.version = "0.3.0"; },
  ]) {
    const saved = JSON.parse(withPorts);
    edit(saved);
    for (const command of ["run", "debug", "check"]) {
      refuse(call(command, { ...moved, text: JSON.stringify(saved) }), /E_VOIDTAPE.*Rebuild from source/);
    }
  }
  const failed = call("run", { ...moved, text: withPorts, input: badScore });
  assert.equal(failed.stdout, "");
  refuse(failed, /E_REQUIRES[\s\S]*main at relocated\.vit:8[\s\S]*route_score at relocated\.vit#library:16[\s\S]*weighted at relocated\.vit#library:5:12/);
});

test("dynamic checks, builds and debug distinguish initial footprint, unknown work and live storage", () => {
  const source = {
    filename: "growing.vic", input: neverRead,
    text: withRoutine(`BUFFER data: List
VAR n: Int
WHILE (< n 40)
  PUSH data (countdown n)
  SET n = (+ n 1)
END WHILE
EMIT out (item data 39)
RELEASE data`, `PURE ROUTINE countdown(n: Int) -> Int
IF (= n 0)
  RETURN 0
END IF
RETURN (+ 1 (countdown (- n 1)))
END ROUTINE`),
  };
  const compiled = compile(source.text, new Meter(standalone));
  const tape = createTape(compiled, []);
  assert.equal(compiled.worst, Infinity);
  for (const command of ["check", "build"]) {
    const result = call(command, source);
    assert.equal(result.status, 0);
    assert.ok(result.stdout.includes(`${tape.bytes} bytes RAM initially, unknown work, up to ${standalone.limits.memory} live guest bytes`));
    assert.doesNotMatch(result.stdout, /Infinity|at most \d+ W|warning/);
    refuse(call(command, { ...source, profile: "manila" }), /E_TARGET/);
  }
  const { artifact } = call("build", source);
  const saved = JSON.parse(artifact);
  assert.equal(saved.program.worst, null);
  assert.equal(saved.program.dynamic, true);
  assert.deepEqual(saved.program.buffers, [{ name: "data", kind: "List" }]);
  assert.equal(call("build", source).artifact, artifact);
  const moved = { filename: "relocated.vit", text: artifact, input: neverRead };
  assert.deepEqual(call("run", moved), { status: 0, stdout: "out: 39\n", stderr: "" });
  assert.deepEqual(call("run", source), call("run", moved));
  const debugResult = call("debug", moved);
  assert.equal(debugResult.status, 0);
  assert.match(debugResult.stdout, /finished.*\nrelocated\.vit:/);
  for (const mode of ["steps", "stepIn", "stepOut"]) {
    assert.deepEqual(call("debug", { ...moved, [mode]: Number.MAX_SAFE_INTEGER }), debugResult);
  }
  const memory = /memory: (\d+) live guest bytes, (\d+) peak/.exec(debugResult.stdout);
  assert.ok(memory);
  assert.ok(Number(memory[2]) > Number(memory[1]));
  for (const change of [
    tape => { tape.program.worst = 1; },
    tape => { tape.program.worst = "Infinity"; },
    tape => { delete tape.program.dynamic; },
    tape => { tape.program.buffers[0].kind = "Text"; },
    tape => { tape.runtime.version = "0.4.0-dev.0"; },
  ]) {
    const altered = JSON.parse(artifact);
    change(altered);
    refuse(call("run", { ...moved, text: JSON.stringify(altered) }), /E_VOIDTAPE.*Rebuild from source/);
  }
  const bounded = JSON.parse(call("build", { text: sheet("EMIT out 1") }).artifact);
  bounded.program.worst = null;
  refuse(call("check", { ...moved, text: JSON.stringify(bounded) }), /E_VOIDTAPE.*Rebuild from source/);
});

test("the CLI preserves inspection output at a host wait and withholds unfinished run output", () => {
  const source = { text: sheet("VAR next: Int\nEMIT out 9\nRECEIVE next\nEMIT out next"), input: neverRead };
  const batch = call("run", source);
  refuse(batch, /E_INPUT_REQUIRED.*Line 8.*portable tape API/);
  assert.equal(batch.stdout, "");
  const waiting = call("debug", source);
  refuse(waiting, /E_INPUT_REQUIRED.*Line 8.*portable tape API/);
  assert.match(waiting.stdout, /waiting.* 1 W[\s\S]*RECEIVE next[\s\S]*out: 9\n$/);
  const entry = call("debug", { ...source, steps: 0 });
  assert.equal(entry.status, 0);
  assert.match(entry.stdout, /paused.*0 W/);
  assert.doesNotMatch(entry.stdout, /out: 9/);
  assert.deepEqual(call("debug", { ...source, stepIn: 0, stepOut: 0 }), entry);
  for (const options of [{ steps: 12 }, { stepIn: 12, stepOut: 12 }, { breakLine: 9 }]) {
    assert.deepEqual(call("debug", { ...source, ...options }), waiting);
  }
});

test("consecutive debugger steps share the batch work ceiling even when each call fits", () => {
  const text = withRoutine(`BUFFER data: List
EMIT out (slow 32768)
EMIT out (slow 32768)`, `PURE ROUTINE slow(n: Int) -> Int
REPEAT n LIMIT 32768
  REPEAT 17 LIMIT 17
  END REPEAT
END REPEAT
RETURN n
END ROUTINE`);
  const source = { text, input: neverRead };
  const paused = call("debug", { ...source, steps: 1 });
  assert.equal(paused.status, 0);
  assert.match(paused.stdout, /paused[\s\S]*out: 32768\n$/);
  const batch = call("run", source);
  assert.equal(batch.stdout, "");
  refuse(batch, /E_WORK_LIMIT/);
  const stopped = call("debug", { ...source, steps: 2 });
  refuse(stopped, /E_WORK_LIMIT/);
  assert.match(stopped.stdout, new RegExp(`fault.*${standalone.limits.steps} W[\\s\\S]*out: 32768\\n$`));
  assert.equal(stopped.stdout.match(/out: 32768/g).length, 1);
});
