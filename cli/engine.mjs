/** Portable command logic. Only the host knows how to obtain text or save a result. */
import {
  backrooms, compile, copyInputs, createTape, execute, LedgerError, Meter, print, report, standalone,
} from "../index.ts";
import { typeName } from "../ledger/types.ts";
import { jobBudget, stationCapacity, stationLimits } from "../stations.ts";

const success = stdout => ({ status: 0, stdout, stderr: "" });
const failure = (message, stdout = "") => ({ status: 1, stdout, stderr: `voidic: ${message}\n` });
const withoutBOM = text => text.replace(/^\uFEFF/, "");
const clean = text => text.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, "�");

function parseJSON(text) {
  try {
    return JSON.parse(withoutBOM(text));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

// Only serialize public locations and type names, not the potentially repeated
// library syntax trees and nested record definitions kept by the compiler.
function encode(target, profile, station, source, library, program) {
  const runtime = { name: "Voidic indexed VM", version: "0.3.0", profile, station };
  const { profile: _profile, ...indexed } = program;
  indexed.locals = program.locals.map(local => ({ ...local, type: typeName(local.type) }));
  indexed.code = program.code.map(row => {
    if (!row.at) return row;
    const { line, column, library } = row.at;
    return { ...row, at: { line, column, library } };
  });
  return JSON.stringify({ format: "Voidtape/1", target, runtime, source, library, program: indexed });
}

function debug(tape, breakLine, steps) {
  if (steps === undefined) return tape.run(breakLine === undefined ? [] : [breakLine]);
  let view = breakLine === undefined ? tape.view() : tape.run([breakLine]);
  for (let i = 0; i < steps && !view.done; i++) view = tape.step();
  return view;
}

export function perform({ command, filename, text, library, libraryName, profile: requested, input, breakLine, steps }) {
  const file = clean(filename);
  const built = /\.vit$/i.test(filename);
  const checking = command === "check" || command === "build";
  if (!checking && command !== "run" && command !== "debug") return failure(`${file}: E_USAGE · Unknown command.`);
  let source = withoutBOM(text);
  let target = requested ?? "standalone";
  if (built) {
    if (command === "build" || library !== undefined) {
      return failure(`${file}: E_VOIDTAPE · A Voidtape already includes its source and library.`);
    }
    const saved = parseJSON(source);
    if (saved?.format !== "Voidtape/1" || typeof saved.source !== "string" || typeof saved.library !== "string"
      || typeof saved.target !== "string") {
      return failure(`${file}: E_VOIDTAPE · Expected a Voidtape/1 build.`);
    }
    target = saved.target;
    source = saved.source;
    library = saved.library;
    libraryName = `${file}#library`;
  } else {
    library = withoutBOM(library ?? "");
  }
  if (target !== "standalone" && !Object.hasOwn(stationLimits.stock, target)) {
    return failure(`${file}: E_PROFILE · Unknown Voidic profile.`);
  }
  if (requested !== undefined && target !== requested) {
    return failure(`${file}: E_PROFILE · This Voidtape targets ${target}. Use its matching profile. `
      + "Simulated stations use stdin and stdout without --input or --save.");
  }
  const station = target === "standalone" ? undefined : stationCapacity(target);
  const profile = station ? backrooms : standalone;

  function location(line, column, inLibrary) {
    const name = inLibrary ? clean(libraryName ?? "library") : file;
    const snippet = (inLibrary ? library : source).split(/\r\n?|\n/, line)[line - 1];
    return `${name}:${line}${column ? ":" + column : ""}\n  ${clean(snippet ?? "").trim().slice(0, 240)}`;
  }
  function diagnostic(error) {
    if (!(error instanceof LedgerError)) throw error;
    let message = report(error);
    if (!built && error.code === "import") {
      message = message.replace("install its library", "supply its library with --library FILE");
    }
    return failure(`${message}\n${location(error.line, error.column, error.library)}`);
  }

  let program;
  try {
    program = compile(source, new Meter(profile), library);
  } catch (error) {
    return diagnostic(error);
  }
  // Compare canonical bytes without walking or stringifying an untrusted tree.
  // Only the locally compiled program ever reaches execute or createTape.
  let artifact;
  if (built || command === "build") {
    artifact = encode(target, profile, station, source, library, program);
    if (built && artifact !== text.trim()) {
      return failure(`${file}: E_VOIDTAPE · Build differs from a fresh compilation. Rebuild from source.`);
    }
  }

  const { limits } = profile;
  let values = [];
  if (checking) {
    // createTape reads lengths only until execution. Never run this estimate.
    values = Array(program.inputs.length).fill(new Array(limits.input));
  } else if (program.inputs.length) {
    const data = typeof input === "function" ? input() : input;
    const ports = data?.trim() ? parseJSON(data) : {};
    if (!ports || typeof ports !== "object" || Array.isArray(ports)) {
      return failure(`${file}: E_INPUT · Expected a JSON object of named port arrays.`);
    }
    const named = new Map(Object.entries(ports).map(([key, value]) => [key.toLowerCase(), value]));
    try {
      values = copyInputs(program, name => named.has(name) ? { values: named.get(name) } : undefined,
        "Supply a JSON object of named port arrays.");
    } catch (error) {
      return diagnostic(error);
    }
  }

  const tape = createTape(program, values);
  const assumption = program.inputs.length && checking ? ` (assuming ${limits.input} values per port)` : "";
  const costs = `${tape.bytes} bytes RAM, at most ${tape.worst} W${assumption}`;
  if (station) {
    const budget = Math.min(jobBudget(station.budget, false), limits.steps);
    if (tape.bytes > station.ram || tape.worst > budget) {
      const reason = tape.bytes > station.ram
        ? `E_RAM · ${target} allows ${station.ram} bytes RAM`
        : `E_BUDGET · ${target} allows ${budget} W`;
      return failure(`${reason}. This job needs ${costs}.\nFirst instruction at ${location(program.code[0].line)}`);
    }
  }
  if (checking) {
    const action = command === "build" ? "built Voidtape" : "checked";
    const rows = program.code.length;
    const result = success(`voidic: ${action} ${file} for ${target} · ${rows} ${rows === 1 ? "row" : "rows"}, ${program.work} W to compile, ${costs}.\n`);
    if (!station && tape.worst > limits.steps) {
      result.stdout += `voidic: warning · The estimate exceeds the standalone limit of ${limits.steps} W. Execution may stop with E_WORK_LIMIT.\n`;
    }
    if (command === "build") result.artifact = artifact + "\n";
    return result;
  }
  if (command === "run") {
    const { events, fault, line, steps } = execute(program, values);
    if (fault) {
      const caller = fault.library ? `\nCalled from ${location(line)}` : "";
      return failure(`${report(fault)} (${steps} W)\n${location(fault.line, fault.column, fault.library)}${caller}`);
    }
    return success(events.map(event => print(event) + "\n").join(""));
  }
  const view = debug(tape, breakLine, steps);
  const state = view.error ? "fault" : view.done ? "finished" : "paused";
  const locals = view.locals.map(({ name, value }) => `${name} = ${value}`).join(", ");
  const stdout = [`voidic: ${state} · ${target} · ${view.steps} W`, location(view.line),
    `locals: ${locals || "(none)"}`, ...view.output].join("\n") + "\n";
  if (!view.error) return success(stdout);
  // TapeView exposes a formatted error and the calling sheet line.
  const inLibrary = / · Library line (\d+)/.exec(view.error);
  return failure(view.error + (inLibrary ? "\n" + location(Number(inLibrary[1]), undefined, true) : ""), stdout);
}
