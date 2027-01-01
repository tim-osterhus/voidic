/**
 * A sheet that can be stopped, inspected and resumed.
 * It pauses only where a statement begins. A checkpoint is a copy of the whole machine state.
 */
import { rank, type Program } from "./program.ts";
import { advance, boot, copy, copyEvent, locate, print, readable, type Event, type State } from "./machine.ts";
import { backrooms, report, type LedgerError } from "./meter.ts";
import { cells as span, isList, isScalar, isText, type Type } from "./types.ts";

export interface TapeView {
  line: number; steps: number; done: boolean; error?: string;
  locals: { name: string; value: string }[];
  output: string[];
  events: Event[];
}
export interface Tape {
  /** Worst-case instructions and working set in bytes. */
  worst: number; bytes: number;
  view(): TapeView;
  step(): TapeView;
  run(breakpoints?: readonly number[]): TapeView;
  checkpoint(): () => Tape;
}

/** Longest value shown for one local. */
const shown = 240;

/** Reads as 42, true, "DOOR", [1, 2] or {site: 1, ok: true}. */
function show(type: Type, cells: State["cells"], start: number) {
  let out = "";
  function add(type: Type, at: number) {
    if (out.length > shown) return;
    if (isScalar(type)) out += cells[at];
    else if (isText(type)) out += `"${readable(cells.slice(at + 1, at + 1 + (cells[at] as number)) as number[])}"`;
    else if (isList(type)) {
      const stride = span(type.of);
      out += "[";
      for (let i = 0; i < type.length! && out.length <= shown; i++) {
        if (i) out += ", ";
        add(type.of, at + i * stride);
      }
      out += "]";
    } else {
      out += "{";
      for (const [i, field] of type.fields.entries()) {
        out += `${i ? ", " : ""}${field.name}: `;
        add(field.type, at + field.offset);
      }
      out += "}";
    }
  }
  add(type, start);
  return out.length > shown ? out.slice(0, shown - 1) + "…" : out;
}

/**
 * What the sheet occupies on a machine: 4 bytes for each row, constant and Int, 1 for each Bool and
 * byte, 4 for each level of REPEAT and one text buffer. Inputs count at the length they have now.
 */
function footprint(program: Program, sizes: readonly number[], text: number) {
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  let level = 0, loops = 0, builds = false;
  for (const { op } of program.code) {
    if (op === "repeat") loops = Math.max(loops, ++level);
    if (op === "next") level--;
    builds ||= op === "open";
  }
  return 4 * (program.code.length + program.constants.length + loops)
    + sum(program.registers.map(r => r.type === "Int" ? 4 : 1)) + sum(program.texts.map(text => text.length))
    + program.memory + program.scratch + (builds ? text : 0)
    + sum(program.inputs.map(({ byte }, i) => sizes[i] * (byte ? 1 : 4)));
}

/** `inputs` are checked copies in the order of program.inputs. */
export function createTape(program: Program, inputs: readonly (readonly number[])[]): Tape {
  const { code } = program;
  const state = boot(program), profile = state.profile ?? backrooms;
  const sizes = inputs.map(values => values.length);
  const worst = rank(code, program.refs, sizes, profile), bytes = footprint(program, sizes, profile.limits.text);
  /** Lines a breakpoint can hold. One set on a comment, VAR or END holds at the next of these. */
  const lines = [...new Set(code.flatMap(row => row.stops ?? []))].sort((a, b) => a - b);

  /** `stage` counts the statements passed that begin at this row: a call, then the routine it calls. */
  interface Paused { state: State; stage: number; started: boolean; done: boolean; fault?: LedgerError }
  function resume({ state, stage, started, done, fault }: Paused): Tape {
    const line = () => {
      const row = code[state.pc];
      return done ? row.line : row.stops![stage];
    };
    function next() {
      if (stage + 1 < code[state.pc].stops!.length) {
        stage++;
        return;
      }
      stage = 0;
      try {
        do done = !advance(program, inputs, state, [code[state.pc]]);
        while (!done && !code[state.pc].stops);
      } catch (error) {
        fault = locate(error, code[state.pc]);
        done = true;
      }
    }
    function view(): TapeView {
      const { pc, steps, registers, cells, scratch, events } = state;
      const locals = program.locals.filter(({ from, to }) => from <= pc && pc < to)
        .map(({ name, type, slot, cell }) => ({ name, value: slot === undefined ? show(type, cells, cell!) : String(registers[slot]) }));
      if (scratch.length) locals.push({ name: "SCRATCH", value: show({ kind: "list", of: "Int", length: scratch.length }, scratch, 0) });
      return {
        line: line(), steps, done, ...(fault && { error: report(fault) }),
        locals, output: events.map(print), events: events.map(copyEvent),
      };
    }
    return {
      worst, bytes, view,
      step() {
        started = true;
        if (!done) next();
        return view();
      },
      run(breakpoints = []) {
        const holds = new Set(breakpoints.map(wanted => lines.find(line => line >= wanted)));
        // A new tape has not passed its first statement yet, so a breakpoint there counts.
        const waits = !started && holds.has(line());
        started = true;
        if (!waits) while (!done) {
          next();
          if (holds.has(line())) break;
        }
        return view();
      },
      checkpoint() {
        const kept: Paused = { state: copy(state), stage, started, done, fault };
        return () => resume({ ...kept, state: copy(kept.state) });
      },
    };
  }
  return resume({ state, stage: 0, started: false, done: false });
}
