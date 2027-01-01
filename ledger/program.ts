/** Indexed instructions and their work bounds, shared by the compiler, machine and debugger. */
import type { Scalar, YieldType } from "./front.ts";
import { backrooms, checkProfile, LedgerError, type Place, type Profile } from "./meter.ts";
import type { Type, Value } from "./types.ts";

const collections = ["sum", "min", "max", "count", "find"] as const;
export type Collection = typeof collections[number];
export const isCollection = (name: string): name is Collection => collections.includes(name as Collection);

export type Operation = "set" | "add" | "sub" | "mul" | "div" | "mod" | "eq" | "lt" | "le" | "not"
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
  /** Line on the sheet. A row from the library has the line that called it, and `at` in the library. */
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
 * Longest possible run from each row to the end, counting every permitted pass. Branches only go
 * forward, so a finite result proves that the program halts. `sizes` are the lengths of the inputs.
 */
export function rank(code: readonly Row[], refs: readonly Ref[], sizes?: readonly number[], profile = backrooms) {
  const { input } = checkProfile(profile).limits;
  const outer: number[] = [];
  let suffix = 0;
  for (let i = code.length - 1; i >= 0; i--) {
    const row = code[i];
    if (row.op === "next") {
      outer.push(suffix);
      suffix = 0;
    }
    suffix = row.op === "repeat" ? outer.pop()! + 1 + row.b * suffix : suffix + cost(row, refs, input, sizes);
    if (!(suffix <= Number.MAX_SAFE_INTEGER)) {
      throw new LedgerError("rank-overflow", "These nested REPEAT limits are too large to count. Lower a LIMIT.", { line: row.line, column: 1 });
    }
  }
  return suffix;
}
