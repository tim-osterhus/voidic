/**
 * The original synchronous Backrooms sheet. These language and execution safeguards are
 * independent of a host's station RAM, storage and job allowances.
 */
export const limits = Object.freeze({
  /** UTF-16 code units in the sheet or installed library, each counted separately. */
  source: 16384,
  units: 8,
  uses: 32,
  /** Nested blocks, expressions and calls. */
  depth: 32,
  /** Syntax nodes plus every operand after pure routines are expanded. */
  nodes: 4096,
  /** Compiler work: characters read, tokens, names, nodes and rows. */
  compile: 65536,
  /** Compiled rows, counting branch labels. */
  rows: 2048,
  pures: 128,
  params: 32,
  yields: 32,
  /** Local names and temporaries per routine. */
  registers: 128,
  /** Scratch bytes. */
  scratch: 128,
  /** Nested REPEAT blocks per routine, and passes through any one of them. */
  loops: 8,
  repeat: 10000,
  /** Bytes in one (slice start length). */
  slice: 32,
  /** Values in one input. */
  input: 512,
  /** RECORD types on a sheet, and fields in each. */
  records: 32,
  fields: 32,
  /** Values in one list, bytes in one text, and bytes of stored values. The memory ceiling
   * applies separately to all initial images and to entry storage plus the live call stack. */
  list: 512,
  text: 128,
  memory: 16384,
  /** Work units executed, including collection costs. */
  steps: 262144,
  /** Output lines. */
  output: 256,
  /** Trace rows kept from the start and the end of a run. */
  traceHead: 160,
  traceTail: 80,
});

export type Limits = { readonly [K in keyof typeof limits]: number };
type Target = "backrooms" | "standalone";

class Profile {
  readonly version = 1;
  readonly target: Target;
  readonly limits: Limits;
  readonly #valid = true;

  constructor(target: Target, overrides: Partial<Limits>) {
    if (target !== "backrooms" && target !== "standalone") throw new TypeError("Unknown Voidic target.");
    if (!overrides || typeof overrides !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(overrides))) {
      throw new TypeError("Expected a plain object of limit overrides.");
    }
    const keys = Reflect.ownKeys(overrides);
    // Each v1 target's defaults are its ceilings. Keep the recursive stack bound unchanged.
    const values: Record<keyof Limits, number> = { ...limits };
    if (target === "standalone") {
      for (const key of Object.keys(limits) as (keyof Limits)[]) if (key !== "depth") values[key] *= 4;
    }
    for (const name of keys) {
      if (!Object.hasOwn(limits, name)) throw new TypeError(`Unknown Voidic limit ${String(name)}.`);
      const key = name as keyof Limits;
      const value = Object.getOwnPropertyDescriptor(overrides, key)!.value;
      if (!Number.isSafeInteger(value) || value < 1 || value > values[key]) {
        throw new RangeError(`Expected ${key} between 1 and ${values[key]}.`);
      }
      values[key] = value;
    }
    this.target = target;
    this.limits = target === "backrooms" && !keys.length ? limits : Object.freeze(values);
    Object.freeze(this);
  }

  static check(profile: Profile) {
    if (!profile || typeof profile !== "object" || !(#valid in profile)) throw new TypeError("Expected a Voidic profile.");
    return profile;
  }
}

export type { Profile };
export const checkProfile = Profile.check;
/** Only the host selects a profile. Bind one instance to a compiler and its meters. */
export const createProfile = (target: Target, overrides: Partial<Limits> = {}): Profile => new Profile(target, overrides);
export const backrooms = createProfile("backrooms");
export const standalone = createProfile("standalone");

/** `library` marks a position in the separately installed library instead of the sheet. */
export interface Place { line: number; column: number; library?: true }

/** A refusal or a halt the player can act on. `code` is stable, `message` is the explanation. */
export class LedgerError extends Error {
  code: string;
  line?: number;
  column?: number;
  library?: true;
  constructor(code: string, message: string, at?: Place) {
    super(message);
    this.code = code;
    this.line = at?.line;
    this.column = at?.column;
    this.library = at?.library;
  }
  /** A limit reached between located checks is reported where the compiler was. */
  settle(at: Place) {
    if (this.line !== undefined) return;
    this.line = at.line;
    this.column = at.column;
    this.library = at.library;
  }
}

export const report = ({ code, line, column, library, message }: LedgerError) =>
  `E_${code.toUpperCase().replaceAll("-", "_")} · ${library ? "Library line" : "Line"} ${line}${column ? ":" + column : ""} · ${message}`;

/** One account for parsing, linking and lowering a sheet. The caller adds the current line. */
export class Meter {
  work = 0;
  nodes = 0;
  readonly #profile: Profile;

  constructor(profile = backrooms) { this.#profile = checkProfile(profile); }
  get profile() { return this.#profile; }

  charge(n = 1) {
    const { limits } = this.#profile;
    this.work += n;
    if (this.work > limits.compile) {
      this.work = limits.compile;
      throw new LedgerError("work-limit", `Compiling stopped at ${limits.compile} W. Shorten the sheet or split its longest formulas.`);
    }
  }

  node(depth: number) {
    const { limits } = this.#profile;
    this.charge();
    if (depth > limits.depth) throw new LedgerError("depth", `Nested deeper than ${limits.depth} levels.`);
    if (++this.nodes > limits.nodes) {
      throw new LedgerError("node-limit", `More than ${limits.nodes} terms after expanding routines. Store repeated work in a LET.`);
    }
  }
}
