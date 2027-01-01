/** Portable command logic. Only the host knows how to obtain text or save a result. */
import {
  backrooms, compile, copyInputs, createTape, execute, LedgerError, Meter, print, report, standalone,
} from "../index.ts";
import { typeName } from "../ledger/types.ts";
import { jobBudget, stationCapacity, stationLimits } from "../stations.ts";
import metadata from "../package.json" with { type: "json" };

const success = stdout => ({ status: 0, stdout, stderr: "" });
const failure = (message, stdout = "") => ({ status: 1, stdout, stderr: `voidic: ${message}\n` });
const withoutBOM = text => text.replace(/^\uFEFF/, "");
const clean = text => text.replace(/[\x00-\x08\x0a-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, "�");
const hostEvents = "Use the portable tape API to supply events, run slices and drain output.";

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
  const runtime = { name: "Voidic indexed VM", version: metadata.version, profile, station };
  const { profile: _profile, ...indexed } = program;
  // Unknown work is Infinity in the compiler and null on the wire.
  if (program.dynamic) indexed.worst = null;
  const locals = items => items.map(local => ({ ...local, type: typeName(local.type) }));
  indexed.locals = locals(program.locals);
  if (program.routines) {
    indexed.routines = program.routines.map(routine => ({ ...routine, locals: locals(routine.locals) }));
  }
  indexed.code = program.code.map(row => {
    if (!row.at) return row;
    const { line, column, library } = row.at;
    return { ...row, at: { line, column, library } };
  });
  return JSON.stringify({ format: "Voidtape/1", target, runtime, source, library, program: indexed });
}

function debug(tape, breakLine, steps, stepIn, stepOut) {
  if (steps === undefined && stepIn === undefined && stepOut === undefined) {
    return tape.run(breakLine === undefined ? [] : [breakLine]);
  }
  let view = breakLine === undefined ? undefined : tape.run([breakLine]);
  for (const [count, method] of [[steps, "step"], [stepIn, "stepIn"], [stepOut, "stepOut"]]) {
    if (view?.done || view?.status === "waiting") break;
    if (count) view = tape[method](count);
  }
  return view ?? tape.view();
}

export function perform({ command, filename, text, library, libraryName, profile: requested, input,
  breakLine, steps, stepIn, stepOut }) {
  const file = clean(filename);
  const built = /\.vit$/i.test(filename);
  const checking = command === "check" || command === "build";
  if (!checking && command !== "run" && command !== "debug") return failure(`${file}: E_USAGE · Unknown command.`);
  if (command === "debug") {
    if (steps !== undefined && (stepIn !== undefined || stepOut !== undefined)) {
      return failure(`${file}: E_USAGE · --steps cannot be combined with --step-in or --step-out.`);
    }
    if ([steps, stepIn, stepOut].some(count => count !== undefined && (!Number.isSafeInteger(count) || count < 0))) {
      return failure(`${file}: E_USAGE · Debug step counts must be nonnegative safe integers.`);
    }
  }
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
  function stackTrace(stack, fault) {
    const active = stack.at(-1);
    const sameSite = fault && active.line === fault.line && active.library === fault.library;
    const sites = stack.map((site, index) => {
      const column = index === stack.length - 1 && sameSite ? fault.column : undefined;
      return `  ${site.name} at ${location(site.line, column, site.library).replace("\n", "\n    ")}`;
    });
    const actual = fault && !sameSite ? location(fault.line, fault.column, fault.library) + "\n" : "";
    return actual + ["Stack", ...sites].join("\n");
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

  let tape;
  try {
    tape = createTape(program, values);
  } catch (error) {
    return diagnostic(error);
  }
  const assumption = program.inputs.length && checking ? ` (assuming ${limits.input} values per port)` : "";
  const costs = program.dynamic
    ? `${tape.bytes} bytes RAM initially${assumption}, unknown work, up to ${limits.memory} live guest bytes during execution`
    : `${tape.bytes} bytes RAM, at most ${tape.worst} W${assumption}`;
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
    if (!station && !program.dynamic && tape.worst > limits.steps) {
      result.stdout += `voidic: warning · The estimate exceeds the standalone limit of ${limits.steps} W. Execution may stop with E_WORK_LIMIT.\n`;
    }
    if (command === "build") result.artifact = artifact + "\n";
    return result;
  }
  if (command === "run") {
    const { events, fault, line, stack, steps } = execute(program, values);
    if (fault) {
      const advice = fault.code === "input-required" ? " " + hostEvents : "";
      const message = `${report(fault)} (${steps} W)${advice}`;
      if (stack) return failure(`${message}\n${stackTrace(stack, fault)}`);
      const caller = fault.library ? `\nCalled from ${location(line)}` : "";
      return failure(`${message}\n${location(fault.line, fault.column, fault.library)}${caller}`);
    }
    return success(events.map(event => print(event) + "\n").join(""));
  }
  const view = debug(tape, breakLine, steps, stepIn, stepOut);
  const state = view.error ? "fault" : view.done ? "finished" : view.status === "waiting" ? "waiting" : "paused";
  const locals = view.locals.map(({ name, value }) => `${name} = ${value}`).join(", ");
  const site = view.stack && !view.done ? stackTrace(view.stack) : location(view.line, undefined, view.stack?.at(-1)?.library);
  const details = [site, `locals: ${locals || "(none)"}`];
  if (program.dynamic) {
    const { liveBytes, peakBytes } = tape.stats();
    details.push(`memory: ${liveBytes} live guest bytes, ${peakBytes} peak`);
  }
  const stdout = [`voidic: ${state} · ${target} · ${view.steps} W`, ...details, ...view.output].join("\n") + "\n";
  if (view.status === "waiting") {
    return failure(`E_INPUT_REQUIRED · Line ${view.line} · RECEIVE needs a host event. ${hostEvents}\n${site}`, stdout);
  }
  if (!view.error) return success(stdout);
  if (view.stack) {
    // Use the predicate or expression coordinates when they differ from the frame's statement.
    const match = /^E_[A-Z0-9_]+ · (Library line|Line) (\d+)(?::(\d+))? · /.exec(view.error);
    const fault = match && { library: match[1] === "Library line" ? true : undefined, line: Number(match[2]),
      column: match[3] === undefined ? undefined : Number(match[3]) };
    return failure(view.error + "\n" + stackTrace(view.stack, fault), stdout);
  }
  // Legacy inlined calls keep their sheet line in TapeView and name the library in the error.
  const inLibrary = / · Library line (\d+)/.exec(view.error);
  return failure(view.error + (inLibrary ? "\n" + location(Number(inLibrary[1]), undefined, true) : ""), stdout);
}
