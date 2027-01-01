/**
 * A sheet that can be stopped, inspected and resumed.
 * Debugger stops are statements. A host slice can also pause between individual rows.
 */
import { frameBounds, programProfile, rank, type Program } from "./program.ts";
import { advance, boot, copy, copyEvent, current, fixedText, locate, print, readable, stackSites,
  type Event, type StackSite, type State } from "./machine.ts";
import { LedgerError, report } from "./meter.ts";
import type { JobLimits } from "./storage.ts";
import { bytes, cells as span, isList, isScalar, isText, type Type } from "./types.ts";

export type Breakpoint = number | { line: number; library?: true };

export interface TapeView {
  line: number; steps: number; done: boolean; error?: string;
  locals: { name: string; value: string }[];
  output: string[];
  events: Event[];
  stack?: StackSite[];
  status?: "suspended" | "waiting" | "done" | "fault";
}
export interface JobStats {
  liveBytes: number; peakBytes: number; bufferBytes: number; depth: number; peakDepth: number;
  metadata: number; inputs: number; outputs: number; checkpoints: number; checkpointBytes: number; history: number;
}
export interface Checkpoint {
  (): DebugTape;
  release(): void;
}
export interface Tape {
  /** Worst-case work (Infinity if unknown) and footprint in bytes, initially for dynamic jobs. */
  worst: number; bytes: number;
  view(): TapeView;
  step(): TapeView;
  stepIn?(): TapeView;
  stepOut?(): TapeView;
  slice?(maxRows: number, incoming?: readonly number[]): TapeView;
  drain?(): Event[];
  stats?(): JobStats;
  run(breakpoints?: readonly Breakpoint[]): TapeView;
  checkpoint(): (() => Tape) & { release?(): void };
}
export interface DebugTape extends Tape {
  /** Repeat one debugger command and format only the final stop. Defaults to one step. */
  step(count?: number): TapeView;
  stepIn(count?: number): TapeView;
  stepOut(count?: number): TapeView;
  /** Standalone dynamic jobs only. The host supplies Int events and drains copied outputs. */
  slice(maxRows: number, incoming?: readonly number[]): TapeView;
  drain(): Event[];
  stats(): JobStats;
  checkpoint(): Checkpoint;
}

/** Longest value shown for one local. */
const shown = 240;

/** Reads as 42, true, "DOOR", [1, 2] or {site: 1, ok: true}. */
function show(type: Type, cells: State["cells"], start: number) {
  let out = "";
  function add(type: Type, at: number) {
    if (out.length > shown) return;
    if (type === "Fixed") out += fixedText(cells[at] as number);
    else if (isScalar(type)) out += cells[at];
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
 * Legacy sheets count one text buffer and four bytes per REPEAT level. Framed sheets count
 * every pending text and loop on the peak call path. Inputs count at their current lengths.
 */
function footprint(program: Program, sizes: readonly number[], text: number, stackBytes?: number) {
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  const stored = 4 * (program.code.length + program.constants.length)
    + sum(program.registers.map(r => bytes(r.type))) + sum(program.texts.map(text => text.length))
    + program.memory + program.scratch + sum(program.inputs.map(({ byte }, i) => sizes[i] * (byte ? 1 : 4)));
  // Each routine descriptor carries four words (start, params, registers and image length).
  if (stackBytes !== undefined) return stored + stackBytes + sum((program.routines ?? []).map(fn => 16 + fn.memory))
    + 4 * sum((program.args ?? []).map(args => args.length));
  let level = 0, loops = 0, builds = false;
  for (const { op } of program.code) {
    if (op === "repeat") loops = Math.max(loops, ++level);
    if (op === "next") level--;
    builds ||= op === "open";
  }
  return stored + 4 * loops + (builds ? text : 0);
}

/** `inputs` are checked copies in the order of program.inputs. */
export function createTape(program: Program, inputs: readonly (readonly number[])[], overrides?: Partial<JobLimits>): DebugTape {
  const { code, routines } = program, profile = programProfile(program);
  let initial: State;
  try {
    initial = boot(program, overrides);
  } catch (error) {
    throw locate(error, code[0]);
  }
  const sizes = inputs.map(values => values.length);
  const bounds = !program.dynamic && routines?.length ? frameBounds(code, program.refs, sizes, profile, routines, program.memory) : undefined;
  const worst = program.dynamic ? Infinity : bounds?.worst ?? rank(code, program.refs, sizes, profile);
  // For a dynamic job this is the initial footprint. stats() tracks subsequent live usage.
  const bytes = footprint(program, sizes, profile.limits.text, program.dynamic ? 0 : bounds?.stackBytes);
  /** Lines a breakpoint can hold. One set on a comment, VAR or END holds at the next of these. */
  const lines = [new Set<number>(), new Set<number>()];
  let body = -1;
  for (let i = 0; i < code.length; i++) {
    if (i === routines?.[body + 1]?.start) body++;
    for (const line of code[i].stops ?? []) lines[routines?.[body]?.library ? 1 : 0].add(line);
  }
  const stops = lines.map(available => [...available].sort((a, b) => a - b));

  /** `stage` counts the statements passed that begin at this row: a call, then the routine it calls. */
  interface Paused { state: State; stage: number; started: boolean; done: boolean; fault?: LedgerError; deadline: number }
  const saved = { checkpoints: 0, checkpointBytes: 0, history: 0 };
  /** All branches share one snapshot budget. The program and checked read-only ports are
   * shared. A restore creates a new live job with the original execution limits. */
  function checkpoint(paused: Paused): Checkpoint {
    const { job, frames, events } = paused.state;
    const site = code[paused.state.pc];
    // One cursor, one record per suspended caller and one per event. Bytes count the
    // live guest image, cursor, buffer descriptors, pending Ints and tagged outputs.
    const records = 1 + (frames?.length ?? 0) + events.length + (job?.incoming.length ?? 0);
    const size = job ? job.storage.liveBytes + 32 + 16 * (program.buffers?.length ?? 0) + 4 * job.incoming.length
      + events.reduce((n, e) => n + 8 + (typeof e.value === "number" ? 4 : e.value.length), 0) : 0;
    if (job) {
      const { limits } = job;
      if (saved.checkpoints >= limits.checkpoints || size > limits.checkpointBytes - saved.checkpointBytes) {
        throw locate(new LedgerError("checkpoint-limit", "Release a checkpoint before saving another."), site);
      }
      if (records > limits.history - saved.history) throw locate(new LedgerError("history-limit", "The saved history is full."), site);
    }
    let kept: Paused | undefined = { ...paused, state: copy(paused.state) };
    saved.checkpoints++;
    saved.checkpointBytes += size;
    saved.history += records;
    function restore() {
      if (!kept) throw locate(new LedgerError("checkpoint-released", "This checkpoint has been released."), site);
      return resume({ ...kept, state: copy(kept.state) });
    }
    restore.release = () => {
      if (!kept) return;
      kept = undefined;
      saved.checkpoints--;
      saved.checkpointBytes -= size;
      saved.history -= records;
    };
    return restore;
  }
  function resume({ state, stage, started, done, fault, deadline }: Paused): DebugTape {
    const depth = () => state.frames?.length ?? 0;
    const waiting = () => !done && code[state.pc].op === "receive" && !state.job!.incoming.length;
    function dynamic() {
      if (!state.job) throw new TypeError("This operation requires a dynamic standalone job.");
      return state.job;
    }
    const line = () => {
      const row = code[state.pc];
      return done ? row.line : row.stops?.[stage] ?? row.line;
    };
    /** A refused row has made no guest changes. A host can drain queued outputs
     * even on the first row, or renew work after earlier rows used some of it. */
    function row(end: number, sliceIndex?: number) {
      const before = state.steps;
      try {
        done = !advance(program, inputs, state, [code[state.pc]], end);
        stage = 0;
      } catch (error) {
        if (sliceIndex !== undefined && error instanceof LedgerError) {
          const canDrain = state.events.length && (error.code === "event-limit" || error.code === "output-limit");
          if (canDrain || (sliceIndex > 0 && error.code === "work-limit")) {
            state.steps = before;
            return false;
          }
        }
        fault = locate(error, code[state.pc], state.frames !== undefined);
        done = true;
      }
      return true;
    }
    function next() {
      if (stage + 1 < (code[state.pc].stops?.length ?? 0)) {
        stage++;
        return;
      }
      do row(deadline); while (!done && !waiting() && !code[state.pc].stops);
    }
    function view(): TapeView {
      const { pc, steps, registers, cells, scratch, events } = state;
      const fn = current(program, state);
      const locals = (fn ?? program).locals.filter(({ from, to }) => from <= pc && pc < to)
        .map(({ name, type, slot, cell }) => ({ name, value: slot === undefined ? show(type, cells, cell!)
          : type === "Fixed" ? fixedText(registers[slot] as number) : String(registers[slot]) }));
      if (!fn && scratch.length) locals.push({ name: "SCRATCH", value: show({ kind: "list", of: "Int", length: scratch.length }, scratch, 0) });
      if (!fn && program.buffers) for (const [id, buffer] of program.buffers.entries()) {
        locals.push({ name: buffer.name, value: `${buffer.kind}[${state.job!.storage.used(id, () => {})}]` });
      }
      return {
        line: line(), steps, done, ...(fault && { error: report(fault) }),
        ...(state.job && { status: fault ? "fault" : done ? "done" : waiting() ? "waiting" : "suspended" }),
        locals, output: events.map(print), events: events.map(copyEvent),
        ...(state.frames && { stack: stackSites(program, state, line()) }),
      };
    }
    function step(mode: "over" | "in" | "out", count = 1) {
      if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Expected a nonnegative step count.");
      for (let i = 0; i < count && !done && !waiting(); i++) {
        started = true;
        const until = mode === "in" ? Infinity : depth() - (mode === "out" ? 1 : 0);
        do next(); while (!done && !waiting() && depth() > until);
      }
      return view();
    }
    return {
      worst, bytes, view,
      step: count => step("over", count),
      stepIn: count => step("in", count),
      stepOut: count => step("out", count),
      stats() {
        const { storage, peakDepth, metadata, incoming } = dynamic();
        return { liveBytes: storage.liveBytes, peakBytes: storage.peakBytes, bufferBytes: storage.bufferBytes,
          depth: depth(), peakDepth, metadata, inputs: incoming.length, outputs: state.events.length, ...saved };
      },
      drain() {
        dynamic();
        const events = state.events.map(copyEvent);
        state.events.length = 0;
        return events;
      },
      slice(maxRows, incoming = []) {
        const job = dynamic();
        if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > profile.limits.steps) {
          throw new RangeError(`A slice takes 1 to ${profile.limits.steps} rows.`);
        }
        if (!Array.isArray(incoming)) throw new TypeError("Expected an array of host events.");
        const n = incoming.length;
        const site = code[state.pc];
        if (done && n) throw locate(new LedgerError("job-ended", "This job has already stopped."), site);
        // RECEIVE immediately frees a slot. Else leave room for the next output so
        // the queue can always be drained if the guest produces before consuming.
        const reserve = n > 0 && site.op !== "receive" ? 1 : 0;
        if (!Number.isSafeInteger(n) || n < 0 || n + reserve > job.limits.events - state.events.length - job.incoming.length) {
          throw locate(new LedgerError("event-limit", "No room for these input events."), site);
        }
        if (n) {
          // Validate a bounded copy before publishing even the first reading.
          const values = Array.from({ length: n }, (_, i) => {
            const x = incoming[i];
            if (!Number.isInteger(x) || x < -2147483648 || x > 2147483647) {
              throw locate(new LedgerError("argument", `Event ${i} does not fit an Int.`), site);
            }
            return x + 0;
          });
          job.incoming.push(...values);
        }
        const end = state.steps + profile.limits.steps;
        for (let i = 0; i < maxRows && !done && !waiting() && state.steps < end; i++) {
          started = true;
          if (!row(end, i)) break;
        }
        // Only the host renews work. All subsequent debugger commands share this allowance.
        deadline = state.steps + profile.limits.steps;
        return view();
      },
      run(breakpoints = []) {
        const holds = [new Set<number>(), new Set<number>()];
        for (const wanted of breakpoints) {
          const site = typeof wanted === "number" ? { line: wanted } : wanted;
          const source = site.library ? 1 : 0;
          const target = stops[source].find(line => line >= site.line);
          if (target !== undefined) holds[source].add(target);
        }
        const hit = () => holds[current(program, state)?.library ? 1 : 0].has(line());
        // A new tape has not passed its first statement yet, so a breakpoint there counts.
        const waits = !started && hit();
        started = true;
        if (!waits) while (!done && !waiting()) {
          next();
          if (hit()) break;
        }
        return view();
      },
      checkpoint() {
        return checkpoint({ state, stage, started, done, fault, deadline });
      },
    };
  }
  return resume({ state: initial, stage: 0, started: false, done: false, deadline: profile.limits.steps });
}
