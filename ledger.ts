/** A sheet can compute and print using the data supplied by its caller. */
import { compile, type Program } from "./ledger/compile.ts";
import { execute, print } from "./ledger/machine.ts";
import { backrooms, checkProfile, LedgerError, limits, Meter, report } from "./ledger/meter.ts";
import { programProfile } from "./ledger/program.ts";
import type { JobLimits } from "./ledger/storage.ts";
import { createTape, type DebugTape, type Tape } from "./ledger/tape.ts";

export { backrooms, LedgerError, limits, report };
export { createProfile, standalone, type Limits, type Profile } from "./ledger/meter.ts";

export type PortData = Record<string, number[]>;
type TapeFailure = { error: string; line?: number };
export type TapeResult = { tape: Tape } | TapeFailure;
export interface LedgerResult {
  ok: boolean; lines: string[]; line?: number; work: number;
  trace: string[];
}

/** Validate and copy the declared ports in program order. A missing port differs from a missing reading. */
export function copyInputs(program: Program, find: (name: string) => { values: unknown } | undefined, hint: string) {
  const { limits } = programProfile(program);
  return program.inputs.map(({ name, byte, line }) => {
    const at = { line, column: 1 };
    const found = find(name);
    if (!found) throw new LedgerError("port", `There is no input ${name}. ${hint}`, at);
    const { values } = found;
    if (!Array.isArray(values)) throw new LedgerError("argument", `${name} has no readings.`, at);
    const { length } = values;
    if (!Number.isSafeInteger(length) || length < 0) throw new LedgerError("argument", `${name} has no readings.`, at);
    if (length > limits.input) {
      throw new LedgerError("argument", `${name} holds ${length} values. A run takes at most ${limits.input}.`, at);
    }
    const [min, max] = byte ? [0, 255] : [-2147483648, 2147483647];
    // A custom iterator or an indexed getter must not grow a port past its checked length.
    return Array.from({ length }, (_, i) => {
      const value: unknown = values[i];
      if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new LedgerError("argument", `${name}[${i}] does not fit Port<${byte ? "Byte" : "Int"}>.`, at);
      }
      return value + 0; // Drops negative zero.
    });
  });
}

function namedInputs(program: Program, inputs: PortData) {
  const ports = new Map(Object.entries(inputs).map(([name, values]) => [name.toLowerCase(), values]));
  return copyInputs(program, name => ports.has(name) ? { values: ports.get(name) } : undefined,
    ports.size ? `This machine has ${[...ports.keys()].join(", ")}.` : "This machine has none.");
}

/** Compile for debugging with optional dynamic job quotas. A library error names its line in the message only. */
export function openTape(source: string, inputs: PortData = {}, library = "",
  build?: (sheet: string, installed: string) => Program, profile = backrooms,
  overrides?: Partial<JobLimits>): { tape: DebugTape } | TapeFailure {
  checkProfile(profile);
  try {
    const program = build ? build(String(source), library) : compile(String(source), new Meter(profile), library);
    if (programProfile(program) !== profile) throw new TypeError("Debugger and program profiles differ.");
    return { tape: createTape(program, namedInputs(program, inputs), overrides) };
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return { error: report(error), ...(!error.library && { line: error.line }) };
  }
}

/**
 * Compile and run one sheet. `lines` are the printed outputs, followed by one E_ line if the sheet
 * was refused or stopped. `line` is set only then. `work` adds compiling and running, and the last
 * trace row gives them separately.
 */
export function run(source: string, inputs: PortData = {}, library = "", profile = backrooms): LedgerResult {
  return runWithInputs(source, program => namedInputs(program, inputs), library, profile);
}

/** For host adapters. Supply checked arrays in declaration order using copyInputs after compilation. */
export function runWithInputs(source: string, collect: (program: Program) => number[][], library = "", profile = backrooms): LedgerResult {
  const meter = new Meter(profile);
  let program: Program;
  let values: number[][];
  try {
    program = compile(String(source), meter, library);
    values = collect(program);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
    return {
      ok: false, lines: [report(error)], ...(!error.library && { line: error.line }),
      work: meter.work, trace: [`Not run · ${meter.work} W to check the sheet`],
    };
  }
  const { events, steps, line, trace, fault } = execute(program, values);
  const lines = events.map(print);
  if (fault) lines.push(report(fault));
  else if (!lines.length) lines.push("Finished without output. Add an EMIT line to print a value.");
  trace.push(`${fault ? "Stopped" : "Finished"} at line ${line} · ${steps} W run + ${meter.work} W to compile ${program.code.length} rows`);
  return { ok: !fault, lines, ...(fault && { line }), work: meter.work + steps, trace };
}
