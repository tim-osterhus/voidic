/**
 * Runs an indexed tape over validated input arrays and tracks arithmetic and bounds faults.
 * The mutable State can be paused, copied and resumed. `execute` runs to completion or a fault
 * and returns the events, work count and trace.
 */
import { programProfile, sorting, type Program, type Ref, type Row } from "./program.ts";
import { backrooms, LedgerError, type Profile } from "./meter.ts";
import type { Value } from "./types.ts";

export interface Event { tag: string; value: number | number[] }
export interface Run {
  events: Event[];
  /** Work done: one for each row, including one that faulted, and one for each value of a list used. */
  steps: number;
  /** Source line of the last row executed. */
  line: number;
  trace: string[];
  fault?: LedgerError;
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
}
/** What a row read and made, for the trace. */
type Step = [row: Row, x?: Value, y?: Value, out?: Value | number[]];

export function boot(program: Program): State {
  const profile = programProfile(program);
  return {
    ...(profile !== backrooms && { profile }),
    pc: 0, steps: 0, registers: program.registers.map(r => r.type === "Int" ? 0 : false), scratch: Array(program.scratch).fill(0),
    cells: [...program.cells], loops: [], text: [], marks: [], events: [],
  };
}
export const copy = (state: State): State => ({
  ...(state.profile && { profile: state.profile }),
  pc: state.pc, steps: state.steps, registers: [...state.registers], scratch: [...state.scratch], cells: [...state.cells],
  loops: [...state.loops], text: [...state.text], marks: [...state.marks], events: state.events.map(copyEvent),
});
export const copyEvent = ({ tag, value }: Event): Event => ({ tag, value: typeof value === "number" ? value : [...value] });

const int = (n: number) => {
  if (n < -2147483648 || n > 2147483647) throw new LedgerError("overflow", "The result does not fit an Int.");
  return n === 0 ? 0 : n; // No negative zero.
};
const divisor = (n: number) => {
  if (n === 0) throw new LedgerError("zero-divisor", "Division by zero.");
  return n;
};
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
export function advance(program: Program, inputs: readonly (readonly number[])[], state: State, record: Step): boolean {
  const { limits } = state.profile ?? backrooms;
  const { constants } = program;
  const { registers, scratch, cells, loops, text, marks, events, pc } = state;
  const row = program.code[pc];
  const get = (n: number) => n < 0 ? constants[~n] : registers[n];
  const num = (n: number) => get(n) as number;
  const tired = () => new LedgerError("work-limit", `Stopped after ${limits.steps} W. Use fewer or shorter REPEAT blocks.`);
  /** Work on many values costs one more for each. */
  const spend = (n: number) => {
    if (state.steps + n > limits.steps) throw tired();
    state.steps += n;
  };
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
  const taken = () => text.splice(marks.pop()!);
  function output(tag: number, value: number | number[]) {
    if (events.length === limits.output) throw new LedgerError("output-limit", `Stopped after ${limits.output} output lines.`);
    record[3] = value;
    events.push({ tag: program.outputs[tag].name, value });
  }

  if (state.steps >= limits.steps) throw tired();
  state.steps++;
  const { op, a, b, c } = row;
  let next = pc + 1;
  switch (op) {
    case "requires": case "ensures":
      if (!(record[1] = get(a))) throw new LedgerError(op, `${op.toUpperCase()} failed in ${row.name}.`, row.at);
      break;
    case "set": record[3] = registers[a] = record[1] = get(b); break;
    case "add": case "sub": case "mul": case "div": case "mod": {
      const x = record[1] = num(b), y = record[2] = num(c);
      record[3] = registers[a] = op === "add" ? int(x + y) : op === "sub" ? int(x - y)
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
      if (op === "emit") value = num(b);
      else {
        const start = record[1] = num(b), length = record[2] = num(c);
        if (length < 1 || length > limits.slice || start < 0 || start + length > scratch.length) {
          throw new LedgerError("span", `Cannot slice ${length} bytes from ${start}. Take 1 to ${limits.slice} bytes inside SCRATCH ${scratch.length}.`);
        }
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
      if (count) loops.push(count);
      else next = c;
      break;
    }
    case "next":
      record[1] = --loops[loops.length - 1];
      if (record[1]) next = a;
      else loops.pop();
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
    case "wipe":
      spend(b);
      for (let i = a; i < a + b; i++) cells[i] = program.cells[i];
      break;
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

    case "open": marks.push(text.length); break;
    case "lit": append(program.texts[a]); break;
    case "span": {
      const start = num(a) + b + 1;
      append(cells.slice(start, start + (cells[start - 1] as number)) as number[]);
      break;
    }
    case "digits": append(Array.from(String(record[1] = num(a)), digit => digit.charCodeAt(0))); break;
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
      if (op === "trim") append(taken().slice(start, start + length));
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
      const at = record[1] = num(b), bytes = taken();
      if (at < 0 || at >= bytes.length) throw new LedgerError("bounds", `This text has no byte ${at}. ${range(bytes.length)}.`);
      record[3] = registers[a] = bytes[at];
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
    case "say": output(a, taken()); break;
    case "keep": {
      const start = num(a) + b, bytes = record[3] = taken();
      if (bytes.length > c) throw new LedgerError("capacity", `${row.name} holds ${c} bytes. This text has ${bytes.length}.`);
      cells[start] = bytes.length;
      for (const [i, byte] of bytes.entries()) cells[start + 1 + i] = byte;
      break;
    }
  }
  state.pc = next;
  return true;
}

/** Say where a stopped run was. A fault in the library names the line there. */
export function locate(error: unknown, { line, at }: Row): LedgerError {
  if (!(error instanceof LedgerError)) throw error;
  error.line = at?.line ?? line;
  error.library = at?.library;
  return error;
}

export function execute(program: Program, inputs: readonly (readonly number[])[]): Run {
  const { code } = program;
  const state = boot(program);
  const { limits } = state.profile ?? backrooms;
  // Keep plain records while running and write sentences for the retained ones afterwards.
  const head: Step[] = [];
  const tail: Step[] = [];
  let rows = 0;
  let row = code[0];
  let fault: LedgerError | undefined;
  try {
    for (;;) {
      const record: Step = [code[state.pc]];
      if (state.steps < limits.steps) {
        [row] = record;
        if (rows < limits.traceHead) head.push(record);
        else tail[(rows - limits.traceHead) % limits.traceTail] = record;
        rows++;
      }
      if (!advance(program, inputs, state, record)) break;
    }
  } catch (error) {
    fault = locate(error, row);
  }

  function describe([{ op, a, b, line, name: part }, x, y, out]: Step) {
    const name = program.registers[a]?.name;
    const to = name ? name + " = " : "";
    const result = out === undefined ? "" : " → " + out;
    const sign: { [op in Row["op"]]?: string } = { add: "+", sub: "-", mul: "*", div: "/", mod: "mod", eq: "=", lt: "<", le: "<=" };
    const what = () => {
      switch (op) {
        case "requires": case "ensures": return `${op.toUpperCase()} ${part} · ${x}`;
        case "set": return `${to}${x}`;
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
        case "char": return `add byte ${x}`;
        case "cut": case "trim": case "take": return `add ${y} bytes from ${x}`;
        case "same": return `${to}compare texts${result}`;
        case "length": return `${to}size of text${result}`;
        case "index": return `${to}text[${x}]${result}`;
        case "keep": return `${part} = "${readable((out ?? []) as number[])}"`;
        default: return `${to}${x} ${sign[op]} ${y}${result}`;
      }
    };
    return `L${line} · ${what()}`;
  }
  const trace = head.map(describe);
  const over = rows - head.length;
  if (over > tail.length) trace.push(`… ${over - tail.length} steps not kept …`);
  const oldest = over > tail.length ? over % limits.traceTail : 0;
  for (let i = 0; i < tail.length; i++) trace.push(describe(tail[(oldest + i) % tail.length]));
  return { events: state.events, steps: state.steps, line: row.line, trace, fault };
}
