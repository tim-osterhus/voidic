/**
 * Runs an indexed tape over validated input arrays and tracks arithmetic and bounds faults.
 * The mutable State can be paused, copied and resumed. `execute` runs to completion or a fault
 * and returns the events, work count and trace.
 */
import { frameBytes, programProfile, registerBytes, setup, sorting, type Program, type Ref, type Row } from "./program.ts";
import { backrooms, LedgerError, type Profile } from "./meter.ts";
import { jobLimits, Storage, type JobLimits } from "./storage.ts";
import type { Value } from "./types.ts";

export interface Event { tag: string; value: number | number[] }
export interface StackSite { name: string; line: number; library?: true }
export interface Run {
  events: Event[];
  /** Executed rows (including a fault), frame initialization and collection work. */
  steps: number;
  /** Sheet line. On a library fault use the nearest sheet caller. */
  line: number;
  trace: string[];
  fault?: LedgerError;
  /** On a framed fault, from the entry call site to the failing statement. */
  stack?: StackSite[];
}
/** One suspended caller. The callee owns fresh registers, cells and REPEAT counters. */
interface Frame {
  pc: number; dest: number; routine: number;
  registers: Value[]; cells: Value[]; loops: number[];
}
export interface State {
  readonly profile?: Profile;
  pc: number;
  steps: number;
  registers: Value[];
  scratch: number[];
  cells: Value[];
  /** Passes left in each REPEAT entered. */
  loops: number[];
  /** Texts being built, one after another, and where each begins. */
  text: number[];
  marks: number[];
  events: Event[];
  frames?: Frame[];
  job?: {
    limits: JobLimits; storage: Storage; metadata: number; peakDepth: number; incoming: number[];
  };
}
/** What a row read and made, for the trace. */
type Step = [row: Row, x?: Value, y?: Value, out?: Value | number[], routine?: number];

export function current(program: Program, state: State) {
  const top = state.frames?.at(-1);
  return top && program.routines![top.routine];
}

export function stackSites(program: Program, state: State, line: number): StackSite[] {
  const sites: StackSite[] = [];
  let owner: { name: string; library?: true } = { name: program.entry };
  const site = (line: number) => ({ name: owner.name, line, ...(owner.library && { library: owner.library }) });
  for (const frame of state.frames!) {
    sites.push(site(program.code[frame.pc].line));
    owner = program.routines![frame.routine];
  }
  sites.push(site(line));
  return sites;
}

/** Count indexed descriptors and operands, independently of guest storage. Each live
 * frame, loop counter and text mark adds one more descriptor at runtime. */
function startJob(program: Program, profile: Profile, overrides?: Partial<JobLimits>): State["job"] {
  if (profile.target !== "standalone") throw new LedgerError("target", "Dynamic jobs need the standalone profile.");
  const limits = jobLimits(overrides);
  let metadata = program.code.length + program.refs.length + program.locals.length + program.registers.length
    + program.constants.length + program.texts.length + program.inputs.length + program.outputs.length
    + (program.buffers?.length ?? 0);
  for (const row of program.code) metadata += row.stops?.length ?? 0;
  for (const fn of program.routines ?? []) metadata += 1 + fn.registers.length + fn.locals.length;
  for (const args of program.args ?? []) metadata += 1 + args.length;
  if (metadata > limits.metadata) throw new LedgerError("metadata-limit", "The job needs too many descriptors.");
  const entry = program.memory + program.scratch + registerBytes(program);
  const storage = new Storage(program.buffers ?? [], Math.min(limits.memory, profile.limits.memory), entry);
  return { storage, limits, metadata, peakDepth: 0, incoming: [] };
}

export function boot(program: Program, overrides?: Partial<JobLimits>): State {
  const profile = programProfile(program);
  // A finite tape needs no job state, but mistakes in supplied host settings still matter.
  if (!program.dynamic && overrides !== undefined) jobLimits(overrides);
  return {
    ...(program.dynamic && { job: startJob(program, profile, overrides) }),
    ...(profile !== backrooms && { profile }),
    ...(program.routines?.length && { frames: [] }),
    pc: 0, steps: 0, registers: program.registers.map(r => r.type === "Bool" ? false : 0), scratch: Array(program.scratch).fill(0),
    cells: [...program.cells], loops: [], text: [], marks: [], events: [],
  };
}
/** Low-level live-state clone. The tape accounts for all pending checkpoint bytes
 * and records before calling this. Host copies do not advance the guest work meter. */
export const copy = (state: State): State => ({
  ...(state.job && { job: {
    ...state.job, storage: state.job.storage.copy(state.job.storage.bufferBytes, () => {}), incoming: [...state.job.incoming],
  } }),
  ...(state.profile && { profile: state.profile }),
  pc: state.pc, steps: state.steps, registers: [...state.registers], scratch: [...state.scratch], cells: [...state.cells],
  loops: [...state.loops], text: [...state.text], marks: [...state.marks], events: state.events.map(copyEvent),
  ...(state.frames && { frames: state.frames.map(frame => ({
    ...frame, registers: [...frame.registers], cells: [...frame.cells], loops: [...frame.loops],
  })) }),
});
export const copyEvent = ({ tag, value }: Event): Event => ({ tag, value: typeof value === "number" ? value : [...value] });

const int = (n: number, fixed = false) => {
  if (n < -2147483648 || n > 2147483647) throw new LedgerError("overflow", fixed
    ? "The result does not fit a Fixed." : "The result does not fit an Int.");
  return n === 0 ? 0 : n; // No negative zero.
};
const divisor = (n: number) => {
  if (n === 0) throw new LedgerError("zero-divisor", "Division by zero.");
  return n;
};
/** Round magnitudes first, then restore the sign, so ties always go away from zero. */
function rounded(n: bigint, d: bigint) {
  const negative = (n < 0n) !== (d < 0n);
  if (n < 0n) n = -n;
  if (d < 0n) d = -d;
  const magnitude = (n + d / 2n) / d;
  return int(Number(negative ? -magnitude : magnitude), true);
}
export function fixedText(value: number) {
  const n = Math.abs(value);
  return (value < 0 ? "-" : "") + Math.trunc(n / 1000) + "." + String(n % 1000).padStart(3, "0");
}
const range = (length: number) => length ? `Positions run from 0 to ${length - 1}` : "It is empty";
const checkByte = (byte: number) => {
  if (byte < 0 || byte > 255) throw new LedgerError("byte", `${byte} does not fit a byte. Use 0 to 255.`);
};
export const readable = (bytes: readonly number[]) => bytes.map(byte =>
  byte >= 32 && byte < 127 ? String.fromCharCode(byte) : "\\x" + byte.toString(16).padStart(2, "0")).join("");
const passes = (n: number) => `${n} pass${n === 1 ? "" : "es"}`;

/** Readable output line. YIELDS best_slip: Int prints as "best slip: 2". */
export const print = ({ tag, value }: Event) =>
  `${tag.replaceAll("_", " ")}: ${typeof value === "number" ? value : readable(value)}`;

/**
 * One row. `inputs` are in the order of program.inputs, already checked and copied by the caller.
 * Returns false after RETURN, which leaves `pc` where it is.
 */
export function advance(program: Program, inputs: readonly (readonly number[])[], state: State, record: Step,
  deadline?: number): boolean {
  const { limits } = state.profile ?? backrooms;
  const { constants } = program;
  const { registers, scratch, cells, loops, text, marks, events, pc, job } = state;
  const workLimit = job && deadline !== undefined ? deadline : limits.steps;
  const row = program.code[pc];
  const get = (n: number) => n < 0 ? constants[~n] : registers[n];
  const num = (n: number) => get(n) as number;
  const tired = () => new LedgerError("work-limit", job ? `This operation exceeds the budget of ${limits.steps} W.`
    : `Stopped after ${limits.steps} W. Use fewer or shorter REPEAT blocks.`);
  /** Work on many values costs one more for each. */
  const spend = (n: number) => {
    if (state.steps + n > workLimit) throw tired();
    state.steps += n;
  };
  function reserve(n: number) {
    if (!job) return;
    if (job.metadata >= job.limits.metadata) throw new LedgerError("metadata-limit", "No room for another descriptor.");
    job.storage.reserve(n);
    job.metadata++;
  }
  function free(n: number, descriptors = 1) {
    if (!job) return;
    job.storage.free(n);
    job.metadata -= descriptors;
  }
  const inside = (at: number, length: number) => {
    if (at < 0 || at >= length) throw new LedgerError("bounds", `${row.name}[${at}] does not exist. ${range(length)}.`);
  };
  const place = ({ base, offset }: Ref) => num(base) + offset;
  /** The part of a list to work on, as a reader of its values. */
  function part(ref: Ref, extra = (n: number) => n) {
    const values = ref.input === undefined ? undefined : inputs[ref.input];
    const n = num(ref.count), length = values?.length ?? ref.length;
    if (n < 0 || n > length) throw new LedgerError("bounds", `${ref.name} has ${length} values. It cannot use ${n}.`);
    spend(extra(n));
    const start = values ? 0 : place(ref);
    return { n, at: (i: number) => values ? values[i] : cells[start + i * ref.stride] };
  }
  /** Add to the newest text. */
  function append(bytes: readonly number[]) {
    if (text.length - marks.at(-1)! + bytes.length > limits.text) {
      throw new LedgerError("text-limit", `A text has at most ${limits.text} bytes. Use a shorter part.`);
    }
    for (const byte of bytes) text.push(byte);
  }
  // Bounded tapes consume completed texts even if a later check fails.
  // Dynamic jobs keep builders live until the row can commit.
  function taken() {
    free(limits.text + 4);
    return text.splice(marks.pop()!);
  }
  function checkOutput() {
    if (events.length === limits.output) throw new LedgerError("output-limit", `Stopped after ${limits.output} output lines.`);
    if (job && events.length + job.incoming.length >= job.limits.events) {
      throw new LedgerError("event-limit", "The pending event queue is full.");
    }
  }
  function output(tag: number, value: number | number[]) {
    record[3] = value;
    events.push({ tag: program.outputs[tag].name, value });
  }

  if (state.steps >= workLimit) throw tired();
  state.steps++;
  const { op, a, b, c } = row;
  let next = pc + 1;
  switch (op) {
    case "call": {
      const fn = program.routines![b], args = program.args![c];
      const depth = job?.limits.frames ?? limits.depth;
      if (state.frames!.length >= depth) throw new LedgerError("depth", `Calls nest at most ${depth} deep.`);
      spend(setup(fn));
      if (job) reserve(frameBytes(fn));
      const slots = fn.registers.map(({ type }, i) => i < fn.params ? get(args[i]) : type === "Bool" ? false : 0);
      state.frames!.push({ pc, dest: a, routine: b, registers, cells, loops });
      if (job) job.peakDepth = Math.max(job.peakDepth, state.frames!.length);
      state.registers = slots;
      state.cells = [...fn.cells];
      state.loops = [];
      next = fn.start;
      break;
    }
    case "ret": {
      if (job) free(frameBytes(current(program, state)!) + 4 * loops.length, 1 + loops.length);
      const frame = state.frames!.pop()!;
      state.registers = frame.registers;
      state.cells = frame.cells;
      state.loops = frame.loops;
      record[3] = frame.registers[frame.dest] = get(a);
      next = frame.pc + 1;
      break;
    }
    case "requires": case "ensures":
      if (!(record[1] = get(a))) throw new LedgerError(op, `${op.toUpperCase()} failed in ${row.name}.`, row.at);
      break;
    case "set": record[3] = registers[a] = record[1] = get(b); break;
    case "fmul": case "fdiv": {
      const x = record[1] = num(b), y = record[2] = num(c);
      record[3] = registers[a] = op === "fmul" ? rounded(BigInt(x) * BigInt(y), 1000n)
        : rounded(BigInt(x) * 1000n, BigInt(divisor(y)));
      break;
    }
    case "add": case "sub": case "mul": case "div": case "mod": {
      const x = record[1] = num(b), y = record[2] = num(c);
      record[3] = registers[a] = op === "add" || op === "sub"
        ? int(op === "add" ? x + y : x - y, (current(program, state) ?? program).registers[a].type === "Fixed")
        // A product that fits an Int is exact in a double, and rounding never brings a larger one back.
        : op === "mul" ? int(x * y) : op === "div" ? int(Math.trunc(x / divisor(y))) : int(x % divisor(y));
      break;
    }
    case "eq": case "lt": case "le": {
      const x = record[1] = get(b), y = record[2] = get(c);
      record[3] = registers[a] = op === "eq" ? x === y : op === "lt" ? x < y : x <= y;
      break;
    }
    case "not": record[1] = get(b); record[3] = registers[a] = !record[1]; break;
    case "push": job!.storage.push(a, record[1] = num(b), spend); break;
    case "pop": job!.storage.pop(a, spend); break;
    case "insert": job!.storage.insert(a, record[1] = num(b), record[2] = num(c), spend); break;
    case "remove": job!.storage.remove(a, record[1] = num(b), spend); break;
    case "release": job!.storage.release(a, spend); break;
    case "used": record[3] = registers[a] = job!.storage.used(b, spend); break;
    case "item": record[3] = registers[a] = job!.storage.item(b, record[1] = num(c), spend); break;
    case "contains": record[3] = registers[a] = job!.storage.contains(b, record[1] = num(c), spend); break;
    case "receive":
      if (!job!.incoming.length) throw new LedgerError("input-required", "RECEIVE needs a host event.");
      record[3] = registers[a] = job!.incoming.shift()!;
      break;
    case "size": record[3] = registers[a] = inputs[b].length; break;
    case "read": {
      const at = record[1] = num(c), values = inputs[b];
      if (at < 0 || at >= values.length) {
        const { name } = program.inputs[b];
        throw new LedgerError("bounds", `${name}[${at}] does not exist. ${range(values.length)}.`);
      }
      record[3] = registers[a] = values[at];
      break;
    }
    case "load": {
      const at = record[1] = num(b);
      if (at < 0 || at >= scratch.length) throw new LedgerError("bounds", `Scratch has no byte ${at}. ${range(scratch.length)}.`);
      record[3] = registers[a] = scratch[at];
      break;
    }
    case "store": {
      const at = record[1] = num(a), byte = record[2] = num(b);
      if (at < 0 || at >= scratch.length) throw new LedgerError("bounds", `Scratch has no byte ${at}. ${range(scratch.length)}.`);
      if (byte < 0 || byte > 255) throw new LedgerError("byte", `${byte} does not fit a byte. Store 0 to 255.`);
      scratch[at] = byte;
      break;
    }
    case "emit": case "copy": {
      let value: number | number[];
      if (op === "emit") {
        checkOutput();
        value = num(b);
      }
      else {
        const start = record[1] = num(b), length = record[2] = num(c);
        if (length < 1 || length > limits.slice || start < 0 || start + length > scratch.length) {
          throw new LedgerError("span", `Cannot slice ${length} bytes from ${start}. Take 1 to ${limits.slice} bytes inside SCRATCH ${scratch.length}.`);
        }
        checkOutput();
        value = scratch.slice(start, start + length);
      }
      output(a, value);
      break;
    }
    case "jmp": next = a; break;
    case "br": if (record[1] = get(a)) next = b; break;
    case "repeat": {
      const count = record[1] = num(a);
      if (count < 0 || count > b) {
        throw new LedgerError("loop-count", count < 0 ? `REPEAT cannot make ${count} passes.` : `REPEAT wants ${passes(count)} but LIMIT is ${b}.`);
      }
      if (count) {
        reserve(4);
        loops.push(count);
      }
      else next = c;
      break;
    }
    case "next":
      record[1] = --loops[loops.length - 1];
      if (record[1]) next = a;
      else {
        free(4);
        loops.pop();
      }
      break;
    case "halt": return false;

    case "seek": {
      const at = record[1] = num(b), { base, length, stride } = program.refs[c];
      inside(at, length);
      registers[a] = num(base) + at * stride;
      break;
    }
    case "get": record[3] = registers[a] = cells[num(b) + c]; break;
    case "put": cells[num(a) + c] = record[1] = get(b); break;
    case "wipe": {
      spend(b);
      const image = (current(program, state) ?? program).cells;
      for (let i = a; i < a + b; i++) cells[i] = image[i];
      break;
    }
    case "move": {
      spend(c);
      const to = place(program.refs[a]), from = place(program.refs[b]);
      cells.copyWithin(to, from, from + c);
      break;
    }
    case "sum": case "min": case "max": {
      const { n, at } = part(program.refs[b]);
      if (!n && op !== "sum") throw new LedgerError("empty", `${op} needs at least one value of ${row.name}.`);
      let result = n ? at(0) as number : 0;
      for (let i = 1; i < n; i++) {
        const value = at(i) as number;
        result = op === "sum" ? int(result + value) : op === "min" ? Math.min(result, value) : Math.max(result, value);
      }
      record[1] = n;
      record[3] = registers[a] = result;
      break;
    }
    case "count": case "find": {
      const wanted = get(c), { n, at } = part(program.refs[b]);
      let count = 0, first = -1;
      for (let i = 0; i < n; i++) {
        if (at(i) !== wanted) continue;
        count++;
        if (first < 0) first = i;
      }
      record[1] = n;
      record[3] = registers[a] = op === "count" ? count : first;
      break;
    }
    case "sort": {
      const ref = program.refs[a], start = place(ref), { stride } = ref;
      const { n } = part(ref, sorting);
      const items = Array.from({ length: n }, (_, i) => cells.slice(start + i * stride, start + (i + 1) * stride));
      items.sort((x, y) => ((x[b] as number) - (y[b] as number)) * (c ? -1 : 1));
      for (const [i, item] of items.entries()) for (let k = 0; k < stride; k++) cells[start + i * stride + k] = item[k];
      record[1] = n;
      break;
    }

    case "open": reserve(limits.text + 4); marks.push(text.length); break;
    case "lit": append(program.texts[a]); break;
    case "span": {
      const start = num(a) + b + 1;
      append(cells.slice(start, start + (cells[start - 1] as number)) as number[]);
      break;
    }
    case "digits": append(Array.from(String(record[1] = num(a)), digit => digit.charCodeAt(0))); break;
    case "fdigits": append(Array.from(fixedText(record[1] = num(a)), digit => digit.charCodeAt(0))); break;
    case "char": {
      const byte = record[1] = num(a);
      checkByte(byte);
      append([byte]);
      break;
    }
    case "cut": case "trim": case "take": {
      const list = op === "take" ? part(program.refs[a], () => 0) : undefined;
      const start = record[1] = num(op === "take" ? b : a), length = record[2] = num(op === "take" ? c : b);
      const size = list?.n ?? (op === "cut" ? scratch.length : text.length - marks.at(-1)!);
      if (length < 0 || start < 0 || start + length > size) {
        throw new LedgerError("span", `Cannot slice ${length} from ${start}. ${row.name ?? (op === "cut" ? "SCRATCH" : "The text")} has ${size}.`);
      }
      // A trimmed text was opened on its own. What is left of it joins the text before it.
      if (op === "trim") {
        if (job && marks.at(-1)! - marks.at(-2)! + length > limits.text) {
          throw new LedgerError("text-limit", `A text has at most ${limits.text} bytes. Use a shorter part.`);
        }
        append(taken().slice(start, start + length));
      }
      else if (op === "cut") append(scratch.slice(start, start + length));
      else {
        if (length > limits.text) throw new LedgerError("text-limit", `A text has at most ${limits.text} bytes. Use a shorter part.`);
        const bytes = Array.from({ length }, (_, i) => list!.at(start + i) as number);
        bytes.forEach(checkByte);
        append(bytes);
      }
      break;
    }
    case "same": {
      const second = taken(), first = taken();
      record[3] = registers[a] = first.length === second.length && first.every((byte, i) => byte === second[i]);
      break;
    }
    case "length": record[3] = registers[a] = taken().length; break;
    case "index": {
      const at = record[1] = num(b), length = text.length - marks.at(-1)!;
      if (at < 0 || at >= length) {
        if (!job) taken();
        throw new LedgerError("bounds", `This text has no byte ${at}. ${range(length)}.`);
      }
      record[3] = registers[a] = taken()[at];
      break;
    }
    case "pick": case "poke": {
      const start = place(program.refs[op === "pick" ? c : a]), at = record[1] = num(b);
      inside(at, cells[start] as number);
      if (op === "pick") record[3] = registers[a] = cells[start + 1 + at];
      else {
        const byte = record[2] = num(c);
        checkByte(byte);
        cells[start + 1 + at] = byte;
      }
      break;
    }
    case "say": {
      const bytes = job ? undefined : taken();
      checkOutput();
      output(a, bytes ?? taken());
      break;
    }
    case "keep": {
      const start = num(a) + b, length = text.length - marks.at(-1)!;
      if (length > c) {
        record[3] = job ? text.slice(marks.at(-1)!) : taken();
        throw new LedgerError("capacity", `${row.name} holds ${c} bytes. This text has ${length}.`);
      }
      const bytes = record[3] = taken();
      cells[start] = bytes.length;
      for (const [i, byte] of bytes.entries()) cells[start + 1 + i] = byte;
      break;
    }
  }
  state.pc = next;
  return true;
}

/** Say where a stopped run was. A fault in the library names the line there. */
export function locate(error: unknown, { line, at }: Row, framed = false): LedgerError {
  if (!(error instanceof LedgerError)) throw error;
  error.line = at?.line ?? line;
  if (framed && at) error.column = at.column;
  error.library = at?.library;
  return error;
}

export function execute(program: Program, inputs: readonly (readonly number[])[], overrides?: Partial<JobLimits>): Run {
  const { code } = program;
  let state: State;
  try {
    state = boot(program, overrides);
  } catch (error) {
    return { events: [], steps: 0, line: code[0].line, trace: [], fault: locate(error, code[0]) };
  }
  const { limits } = state.profile ?? backrooms;
  const history = state.job?.limits.history ?? Infinity;
  const headSize = Math.min(limits.traceHead, history), tailSize = Math.min(limits.traceTail, history - headSize);
  // Keep plain records while running and write sentences for the retained ones afterwards.
  const head: Step[] = [];
  const tail: Step[] = [];
  let rows = 0;
  let row = code[0];
  let fault: LedgerError | undefined;
  try {
    for (;;) {
      const record: Step = [code[state.pc]];
      if (state.frames?.length) record[4] = state.frames.at(-1)!.routine;
      if (state.steps < limits.steps) {
        [row] = record;
        if (rows < headSize) head.push(record);
        else if (tailSize) tail[(rows - headSize) % tailSize] = record;
        rows++;
      }
      if (!advance(program, inputs, state, record)) break;
    }
  } catch (error) {
    if (state.frames || state.job) row = code[state.pc];
    fault = locate(error, row, state.frames !== undefined);
  }

  function describe([{ op, a, b, line, name: part }, x, y, out, routine]: Step) {
    const fn = routine === undefined ? undefined : program.routines![routine];
    const name = (fn ?? program).registers[a]?.name;
    const to = name ? name + " = " : "";
    const result = out === undefined ? "" : " → " + out;
    const sign: { [op in Row["op"]]?: string } = { add: "+", sub: "-", mul: "*", div: "/", mod: "mod", eq: "=", lt: "<", le: "<=" };
    const what = () => {
      switch (op) {
        case "call": return `CALL ${program.routines![b].name}`;
        case "ret": return `RETURN${result}`;
        case "fmul": case "fdiv": return `${to}${x} ${op} ${y}${result}`;
        case "requires": case "ensures": return `${op.toUpperCase()} ${part} · ${x}`;
        case "set": return `${to}${x}`;
        case "receive": return `${to}RECEIVE${result}`;
        case "push": case "remove": return `${op.toUpperCase()} ${part} ${x}`;
        case "insert": return `INSERT ${part} ${x} ${y}`;
        case "pop": case "release": return `${op.toUpperCase()} ${part}`;
        case "used": return `${to}used ${part}${result}`;
        case "item": case "contains": return `${to}${op} ${part} ${x}${result}`;
        case "not": return `${to}not ${x}${result}`;
        case "size": return `${to}size ${program.inputs[b].name}${result}`;
        case "read": return `${to}${program.inputs[b].name}[${x}]${result}`;
        case "load": return `${to}load ${x}${result}`;
        case "store": return `store ${x} ← ${y}`;
        case "emit": case "copy": case "say": return out === undefined ? "EMIT " + program.outputs[a].name
          : "EMIT " + print({ tag: program.outputs[a].name, value: out as number | number[] });
        case "jmp": return `go to line ${code[a].line}`;
        case "br": return x ? `true, go to line ${code[b].line}` : "false, continue";
        case "repeat": return x ? `REPEAT ${passes(x as number)}` : "REPEAT skipped";
        case "next": return x ? `END REPEAT, ${x} left` : "END REPEAT, done";
        case "halt": return "RETURN";
        case "seek": return `${part}[${x}]`;
        case "pick": return `${to}${part}[${x}]${result}`;
        case "poke": return `${part}[${x}] = ${y}`;
        case "get": return `${to}${part}${result}`;
        case "put": return `${part} = ${x}`;
        case "wipe": return `${part} starts over`;
        case "move": return `${part} = ${program.refs[b].name}`;
        case "sum": case "min": case "max": case "count": case "find": return `${to}${op} ${part}, ${x ?? "?"} values${result}`;
        case "sort": return `sort ${part}, ${x ?? "?"} values`;
        case "open": return "new text";
        case "lit": return `add "${readable(program.texts[a])}"`;
        case "span": return "add stored text";
        case "digits": return `add number ${x}`;
        case "fdigits": return `add number ${fixedText(x as number)}`;
        case "char": return `add byte ${x}`;
        case "cut": case "trim": case "take": return `add ${y} bytes from ${x}`;
        case "same": return `${to}compare texts${result}`;
        case "length": return `${to}size of text${result}`;
        case "index": return `${to}text[${x}]${result}`;
        case "keep": return `${part} = "${readable((out ?? []) as number[])}"`;
        default: return `${to}${x} ${sign[op]} ${y}${result}`;
      }
    };
    return `${fn ? (fn.library ? "Library " : "") + fn.name + " " : ""}L${line} · ${what()}`;
  }
  const trace = head.map(describe);
  const over = rows - head.length;
  if (over > tail.length && head.length + tail.length < history) trace.push(`… ${over - tail.length} steps not kept …`);
  const oldest = over > tail.length && tailSize ? over % tailSize : 0;
  for (let i = 0; i < tail.length; i++) trace.push(describe(tail[(oldest + i) % tail.length]));
  const stack = fault && state.frames && stackSites(program, state, row.line);
  let line = row.line;
  if (stack) for (const site of stack) {
    if (!site.library) line = site.line;
    if (trace.length < history) trace.push(`at ${site.name} (${site.library ? "Library " : ""}L${site.line})`);
  }
  return { events: state.events, steps: state.steps, line, trace, fault, ...(stack && { stack }) };
}
