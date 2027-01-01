/** Standalone host quotas. The effective guest memory limit also obeys the program profile. */
import { LedgerError } from "./meter.ts";

const ceilings = Object.freeze({
  memory: 0x7fffffff, frames: 1024, metadata: 65536, events: 1024,
  checkpoints: 64, checkpointBytes: 4 * 1024 * 1024, history: 4096,
});
export type JobLimits = { readonly [K in keyof typeof ceilings]: number };

function count(n: number, name: string, max: number = ceilings.memory) {
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new RangeError(`Expected ${name} between 0 and ${max}.`);
  return n;
}

/** Zero disables a resource. Reject typos and accessors instead of silently taking defaults. */
export function jobLimits(overrides: Partial<JobLimits> = {}): JobLimits {
  if (!overrides || typeof overrides !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(overrides))) {
    throw new TypeError("Expected a plain object of job limits.");
  }
  const values: Record<keyof JobLimits, number> = { ...ceilings };
  for (const name of Reflect.ownKeys(overrides)) {
    if (!Object.hasOwn(ceilings, name)) throw new TypeError(`Unknown job limit ${String(name)}.`);
    const key = name as keyof JobLimits;
    values[key] = count(Object.getOwnPropertyDescriptor(overrides, key)!.value, key, ceilings[key]);
  }
  return Object.freeze(values);
}

export type BufferKind = "List" | "Text" | "Map";
interface Declaration { name: string; kind: BufferKind }
interface Region extends Declaration {
  used: number;
  /** Maps interleave key and value. Text has one byte per element. Lists have one Int per element. */
  data: Int32Array | Uint8Array | null;
}
type Spend = (work: number) => void;

function integer(value: number) {
  if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
    throw new LedgerError("overflow", "Expected a signed Int.");
  }
}

/** A host may also refuse a typed array that fits the logical quota. */
function allocate(kind: BufferKind, slots: number) {
  try {
    return kind === "Text" ? new Uint8Array(slots) : new Int32Array(slots);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new LedgerError("memory-limit", `Cannot allocate ${slots} slots for a ${kind} buffer.`);
  }
}

/** One job's guest bytes. Descriptor slots are charged to the VM's separate metadata quota.
 * Every operation spends before committing. The VM charges the instruction itself. */
export class Storage {
  readonly #regions: Region[] = [];
  readonly #memory: number;
  readonly #entry: number;
  #live = 0;
  #peak = 0;
  #buffers = 0;

  constructor(declarations: readonly Declaration[], memory: number, entryBytes: number) {
    this.#memory = count(memory, "memory");
    this.#entry = count(entryBytes, "entry bytes");
    this.reserve(entryBytes);
    if (!Array.isArray(declarations)) throw new TypeError("Expected buffer declarations.");
    count(declarations.length, "buffers", ceilings.metadata);
    for (const { name, kind } of declarations) {
      if (typeof name !== "string" || !name || (kind !== "List" && kind !== "Map" && kind !== "Text")) {
        throw new TypeError("Invalid buffer declaration.");
      }
      this.#regions.push({ name, kind, used: 0, data: null });
    }
  }

  get liveBytes() { return this.#live; }
  get peakBytes() { return this.#peak; }
  get bufferBytes() { return this.#buffers; }

  /** Check before creating a frame, then reserve once the host allocation succeeds. */
  check(bytes: number) {
    if (count(bytes, "bytes") > this.#memory - this.#live) {
      throw new LedgerError("memory-limit", `Need ${this.#live + bytes} live bytes. This job allows ${this.#memory}.`);
    }
  }
  reserve(bytes: number) {
    this.check(bytes);
    this.#live += bytes;
    this.#peak = Math.max(this.#peak, this.#live);
  }
  free(bytes: number) {
    this.#live -= count(bytes, "released bytes", this.#live - this.#entry - this.#buffers);
  }

  /** The caller budgets the rest of the snapshot separately, including its metadata.
   * Preserve capacity as well as contents so replay pays the same growth costs. */
  copy(availableBytes: number, spend: Spend): Storage {
    if (this.#buffers > count(availableBytes, "copy budget")) {
      throw new LedgerError("checkpoint-limit", `Copying the buffers needs ${this.#buffers} bytes.`);
    }
    spend(this.#regions.length);
    for (const region of this.#regions) if (region.data) spend(region.data.length);
    const result = new Storage(this.#regions, this.#memory, this.#entry);
    for (const [i, { data, used, kind }] of this.#regions.entries()) {
      const target = result.#regions[i];
      if (data) {
        target.data = allocate(kind, data.length);
        target.data.set(data);
      }
      target.used = used;
    }
    result.#live = this.#live;
    result.#peak = this.#peak;
    result.#buffers = this.#buffers;
    return result;
  }

  #region(id: number, expected?: "sequence" | "map") {
    const r = this.#regions[count(id, "buffer index", this.#regions.length - 1)];
    if (expected && (r.kind === "Map") !== (expected === "map")) throw new TypeError(`Expected a ${expected} buffer.`);
    return r;
  }

  /** Double capacity from one element. Both arrays must fit until the copy completes.
   * Charge one unit per new slot initialized and one for each old slot copied. */
  #grow(r: Region, spend: Spend) {
    const stride = r.kind === "Map" ? 2 : 1;
    const old = r.data;
    if (old && r.used * stride < old.length) return old;
    const slots = old ? old.length * 2 : stride;
    const bytes = slots * (r.kind === "Text" ? 1 : 4);
    this.check(bytes);
    spend(slots + (old?.length ?? 0));
    const data = allocate(r.kind, slots);
    if (old) data.set(old);
    this.#peak = Math.max(this.#peak, this.#live + bytes);
    const delta = bytes - (old?.byteLength ?? 0);
    this.#live += delta;
    this.#buffers += delta;
    return r.data = data;
  }

  used(id: number, spend: Spend) {
    const r = this.#region(id);
    spend(1);
    return r.used;
  }
  push(id: number, value: number, spend: Spend) {
    const r = this.#region(id, "sequence");
    integer(value);
    if (r.kind === "Text" && (value < 0 || value > 255)) {
      throw new LedgerError("byte", `${value} does not fit a byte in ${r.name}. Use 0 to 255.`);
    }
    spend(1);
    const data = this.#grow(r, spend);
    data[r.used++] = value;
  }
  pop(id: number, spend: Spend) {
    const r = this.#region(id, "sequence");
    if (!r.used) throw new LedgerError("bounds", `${r.name} is empty.`);
    spend(1);
    r.used--;
  }

  /** Unordered map. Charge the entire bounded scan up front, including on an early hit. */
  #find(r: Region, key: number, spend: Spend) {
    integer(key);
    spend(r.used);
    for (let i = 0; i < r.used * 2; i += 2) if (r.data![i] === key) return i;
    return -1;
  }
  contains(id: number, key: number, spend: Spend) {
    const r = this.#region(id, "map");
    spend(1);
    return this.#find(r, key, spend) >= 0;
  }
  item(id: number, key: number, spend: Spend) {
    const r = this.#region(id);
    spend(1);
    if (r.kind === "Map") {
      const i = this.#find(r, key, spend);
      if (i < 0) throw new LedgerError("missing-key", `${r.name} has no key ${key}.`);
      return r.data![i + 1];
    }
    integer(key);
    if (key < 0 || key >= r.used) throw new LedgerError("bounds", `${r.name}[${key}] does not exist.`);
    return r.data![key];
  }
  insert(id: number, key: number, value: number, spend: Spend) {
    const r = this.#region(id, "map");
    integer(value);
    const i = this.#find(r, key, spend);
    if (i >= 0) {
      spend(1);
      r.data![i + 1] = value;
    } else {
      spend(2);
      const data = this.#grow(r, spend);
      data[2 * r.used] = key;
      data[2 * r.used + 1] = value;
      r.used++;
    }
  }
  remove(id: number, key: number, spend: Spend) {
    const r = this.#region(id, "map");
    const i = this.#find(r, key, spend);
    if (i < 0) throw new LedgerError("missing-key", `${r.name} has no key ${key}.`);
    const last = 2 * (r.used - 1);
    // No iteration order is exposed, so the last pair can fill the gap.
    spend(i === last ? 1 : 3);
    if (i !== last) {
      r.data![i] = r.data![last];
      r.data![i + 1] = r.data![last + 1];
    }
    r.used--;
  }
  release(id: number, spend: Spend) {
    const r = this.#region(id);
    spend(1);
    const bytes = r.data?.byteLength ?? 0;
    r.data = null;
    r.used = 0;
    this.#live -= bytes;
    this.#buffers -= bytes;
  }
}
