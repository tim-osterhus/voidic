/** Indexed instructions and their work bounds, shared by the compiler, machine and debugger. */
import type { Scalar, YieldType } from "./front.ts";
import type { BufferKind } from "./storage.ts";
import { backrooms, checkProfile, LedgerError, type Place, type Profile } from "./meter.ts";
import { bytes, type Type, type Value } from "./types.ts";

const collections = ["sum", "min", "max", "count", "find"] as const;
export type Collection = typeof collections[number];
export const isCollection = (name: string): name is Collection => collections.includes(name as Collection);

export type Operation = "set" | "add" | "sub" | "mul" | "div" | "mod" | "eq" | "lt" | "le" | "not"
  | "push" | "pop" | "insert" | "remove" | "release" | "used" | "item" | "contains" | "receive"
  | "call" | "ret" | "fmul" | "fdiv" | "fdigits"
  | "size" | "read" | "load" | "store" | "emit" | "copy" | "jmp" | "br" | "repeat" | "next" | "halt"
  | "seek" | "get" | "put" | "move" | "wipe" | Collection | "sort"
  | "open" | "lit" | "span" | "digits" | "char" | "cut" | "take" | "trim"
  | "same" | "length" | "index" | "say" | "keep" | "pick" | "poke" | "requires" | "ensures";

/**
 * Operands by operation. A destination is a register slot. A value is a slot, or ~n for constant n.
 *   set/not/load dest value · arithmetic and comparison dest value value
 *   size dest input · read dest input value · store value value
 *   emit output value · copy output value value · jmp row · br value row
 *   repeat value limit exit · next first
 *   push buffer value · pop/release buffer · insert buffer key value · remove buffer key
 *   used dest buffer · item/contains dest buffer key · receive dest
 *   call dest routine args · ret value · fmul/fdiv dest value value · fdigits value
 *   requires/ensures value · the name identifies the routine and at locates the predicate
 * Cells are addressed by a value and a fixed offset. A ref is an index in program.refs.
 *   seek dest value ref · get dest value offset · put value value offset
 *   move ref ref cells · wipe cell cells · sum/min/max dest ref · count/find dest ref value
 *   sort ref key down · pick dest value ref · poke ref value value
 * Text is built on a stack. open starts one, the next group adds to it and the last uses it up.
 *   open · lit text · span value offset · digits/char value · cut value value · take ref value value
 *   trim value value
 *   same dest (two texts) · length dest · index dest value · say output · keep value offset capacity
 */
export interface Row {
  op: Operation; a: number; b: number; c: number;
  /** Line in the current frame. Inlined library rows keep their caller line and library `at`. */
  line: number;
  at?: Place;
  /** What the row reads or changes, for faults and the trace. */
  name?: string;
  /** Lines of statements that begin here. A debugger stops at each in turn. */
  stops?: number[];
}
/** Where a list, text or record is: an input, or a value plus a fixed offset. */
export interface Loc { input?: number; base: number; offset: number; stride: number; length: number }
/** `count` is a value: how much of the list to use. */
export interface Ref extends Loc { name: string; count: number }
/** A declared local. It can be read from row `from` up to `to`. */
export interface Local { name: string; type: Type; slot?: number; cell?: number; from: number; to: number }
/** One body in code[start..end), with parameters in the first slots. */
export interface RoutineCode {
  name: string; library?: true; start: number; end: number; params: number;
  registers: Program["registers"]; locals: Local[]; cells: Value[]; memory: number;
}
export interface Program {
  /** Omitted on legacy sheets. Hosts keep this trusted instance with the indexed program. */
  readonly profile?: Profile;
  entry: string;
  inputs: { name: string; byte: boolean; line: number }[];
  outputs: { name: string; type: YieldType }[];
  /** A slot without a name is a compiler temporary. */
  registers: { name?: string; type: Scalar }[];
  constants: Value[];
  scratch: number;
  locals: Local[];
  refs: Ref[];
  texts: number[][];
  /** Starting contents of the cells, and the bytes they stand for. */
  cells: Value[];
  memory: number;
  code: Row[];
  /** Entry comes first, followed by framed bodies in code order. Arguments are caller operands. */
  routines?: RoutineCode[];
  args?: number[][];
  /** Standalone jobs with a runtime resource budget. Their work bound is unknown (Infinity). */
  dynamic?: true;
  buffers?: { name: string; kind: BufferKind }[];
  /** Most steps this program can take if every REPEAT reaches its LIMIT and every input is full. */
  worst: number;
  work: number;
}

export const programProfile = ({ profile = backrooms }: Program) => checkProfile(profile);

/** Steps to sort n values. */
export const sorting = (n: number) => n * Math.ceil(Math.log2(n + 1));
/** Most steps one row can take. Work on a list or a whole copy costs one more for each value it touches. */
function cost({ op, a, b, c }: Row, refs: readonly Ref[], inputLimit: number, sizes?: readonly number[]) {
  if (op === "wipe") return 1 + b;
  if (op === "move") return 1 + c;
  if (op === "sort") return 1 + sorting(refs[a].length);
  if (!isCollection(op)) return 1;
  const { input, length } = refs[b];
  return 1 + (input === undefined ? length : sizes?.[input] ?? inputLimit);
}

/**
 * Conservative upper bound for compiler-issued rows. Count every permitted pass and both arms
 * of forward branches. For calls, supply the routine table and the entry's stored collection bytes.
 */
export function rank(code: readonly Row[], refs: readonly Ref[], sizes?: readonly number[], profile = backrooms,
  routines?: readonly RoutineCode[], entryMemory = 0) {
  if (routines?.length) return frameBounds(code, refs, sizes, profile, routines, entryMemory).worst;
  const { input } = checkProfile(profile).limits;
  if (dynamicWork(code, [], profile)) return Infinity;
  return weigh(code, refs, sizes, input, 0, code.length);
}

/** Inspect reachable bodies before weighing any of them. A cycle may be longer than
 * the syntax depth, so use an explicit stack. NEXT is bounded by its REPEAT. */
function dynamicWork(code: readonly Row[], routines: readonly RoutineCode[], profile: Profile) {
  const active = new Set<number>(), finished = new Set<number>();
  const stack = [{ id: -1, pc: 0, end: routines[0]?.start ?? code.length }];
  while (stack.length) {
    const frame = stack.at(-1)!;
    if (frame.pc === frame.end) {
      active.delete(frame.id);
      finished.add(frame.id);
      stack.pop();
      continue;
    }
    const pc = frame.pc++, { op, a, b, c, at, line } = code[pc];
    if ((op === "jmp" && a <= pc) || (op === "br" && b <= pc) || (op === "repeat" && c <= pc)) {
      if (profile.target === "standalone") return true;
      throw new LedgerError("target", "A bounded branch must go forward.", at ?? { line, column: 1 });
    }
    switch (op) {
      case "push": case "pop": case "insert": case "remove": case "release":
      case "used": case "item": case "contains": case "receive": return true;
      case "call": {
        if (!routines.length || finished.has(b)) break;
        if (active.has(b)) return profile.target === "standalone";
        active.add(b);
        const { start, end } = routines[b];
        stack.push({ id: b, pc: start, end });
      }
    }
  }
  return false;
}

function weigh(code: readonly Row[], refs: readonly Ref[], sizes: readonly number[] | undefined,
  input: number, start: number, end: number, visit?: (row: Row, loops: number) => number) {
  const outer: number[] = [];
  let suffix = 0;
  for (let i = end - 1; i >= start; i--) {
    const row = code[i];
    if (row.op === "next") {
      outer.push(suffix);
      suffix = 0;
    }
    if (row.op === "call" && !visit) throw new TypeError("Ranking a call requires the program's routines.");
    const extra = visit ? visit(row, outer.length) : 0;
    suffix = row.op === "repeat" ? outer.pop()! + 1 + row.b * suffix : suffix + cost(row, refs, input, sizes) + extra;
    if (!(suffix <= Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError("rank-overflow", "These nested REPEAT limits are too large to count. Lower a LIMIT.",
        visit && row.at ? row.at : { line: row.line, column: 1 });
    }
  }
  return suffix;
}

/** A call initializes every slot once, including parameters, and copies the initial cell image. */
export const setup = (routine: RoutineCode) => routine.registers.length + routine.cells.length;
export const registerBytes = (body: Program | RoutineCode) => body.registers.reduce((n, r) => n + bytes(r.type), 0);
/** Three words save the routine, call site and destination. */
export const frameBytes = (fn: RoutineCode) => 12 + fn.memory + registerBytes(fn);

/** Sum work at each call site, but reserve only the peak live path. Each reachable body is
 * measured once. Walking backwards, a consumer opens a buffer and its matching OPEN closes it.
 * Statements balance their text stack, so a caller can keep partial texts during a nested call. */
export function frameBounds(code: readonly Row[], refs: readonly Ref[], sizes: readonly number[] | undefined,
  profile: Profile, routines: readonly RoutineCode[], entryMemory: number) {
  const { limits } = checkProfile(profile);
  if (dynamicWork(code, routines, profile)) return { worst: Infinity, stackBytes: Infinity, depth: Infinity };
  type Bound = { worst: number; stackBytes: number; depth: number };
  const memo = new Map<RoutineCode, Bound>();
  const active = new Set<RoutineCode>();
  function body(level: number, fn?: RoutineCode): Bound {
    if (fn) active.add(fn);
    let texts = 0, peak = 0, depth = 0;
    const worst = weigh(code, refs, sizes, limits.input, fn?.start ?? 0, fn?.end ?? routines[0].start, (row, loops) => {
      switch (row.op) {
        case "open": texts--; break;
        case "same": texts += 2; break;
        case "trim": case "length": case "index": case "say": case "keep": texts++; break;
      }
      const pending = loops * 4 + texts * (limits.text + 4);
      peak = Math.max(peak, pending);
      if (row.op !== "call") return 0;
      const callee = routines[row.b], at = row.at ?? { line: row.line, column: 1 };
      if (active.has(callee)) throw new LedgerError("recursion", `${callee.name} calls itself.`, at);
      if (level >= limits.depth) throw new LedgerError("depth", `Calls nest at most ${limits.depth} deep.`, at);
      const child = memo.get(callee) ?? body(level + 1, callee);
      depth = Math.max(depth, 1 + child.depth);
      if (level + depth > limits.depth) throw new LedgerError("depth", `Calls nest at most ${limits.depth} deep.`, at);
      peak = Math.max(peak, pending + child.stackBytes);
      const live = entryMemory + pending + child.stackBytes;
      if (!fn && live > limits.memory) {
        throw new LedgerError("memory", `Calls and stored values need ${live} bytes. A sheet has ${limits.memory}.`, at);
      }
      return setup(callee) + child.worst;
    });
    const stackBytes = fn ? peak + frameBytes(fn) : peak;
    const result = { worst, stackBytes, depth };
    if (fn) {
      active.delete(fn);
      memo.set(fn, result);
    }
    return result;
  }
  return body(0);
}
