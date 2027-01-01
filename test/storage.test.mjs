import assert from "node:assert/strict";
import { test } from "node:test";
import { LedgerError } from "voidic/ledger/meter";
import { jobLimits, Storage } from "voidic/ledger/storage";

const list = 0, text = 1, map = 2;
const declarations = [{ name: "left", kind: "List" }, { name: "word", kind: "Text" }, { name: "index", kind: "Map" }];
const storage = (memory = 65536, entry = 0) => new Storage(declarations, memory, entry);
const inspect = () => {};
const usage = s => [s.liveBytes, s.peakBytes, s.bufferBytes, ...declarations.map((_, id) => s.used(id, inspect))];
function budget(units) {
  return n => {
    assert.ok(Number.isSafeInteger(n) && n >= 0);
    if (units < n) throw new LedgerError("work-limit", "Out of work.");
    units -= n;
  };
}

test("job quotas snapshot only known integer fields, including zero, never invoking accessors", () => {
  const raw = { memory: 8, events: 0 }, checked = jobLimits(raw);
  raw.memory = 9;
  assert.equal(checked.memory, 8);
  assert.equal(checked.events, 0);
  assert.ok(Object.isFrozen(checked));
  assert.throws(() => { checked.events++; }, TypeError);
  assert.deepEqual(jobLimits(Object.create(null)), jobLimits());
  assert.deepEqual(jobLimits(checked), checked);
  for (const raw of [false, 1, "", [], null, { frame: 1 }, { [Symbol()]: 1 }, { ["__proto__"]: 1 },
    Object.create({ events: 1 }), { get events() { throw new Error("getter executed"); } }]) {
    assert.throws(() => jobLimits(raw), /Expected|Unknown/);
  }
  const defaults = jobLimits();
  assert.deepEqual(Object.keys(defaults).sort(),
    ["checkpointBytes", "checkpoints", "events", "frames", "history", "memory", "metadata"]);
  for (const [name, max] of Object.entries(defaults)) {
    for (const value of [0, 1, max]) assert.equal(jobLimits({ [name]: value })[name], value);
    for (const value of [undefined, null, true, "1", -1, 0.1, NaN, Infinity, max + 1, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => jobLimits({ [name]: value }), RangeError);
    }
  }
});

test("entry, suspended frames and resize overlap share one budget, including zero and exact edges", () => {
  assert.throws(() => storage(0, 1), { code: "memory-limit" });
  const empty = storage(0);
  for (const id of [list, text]) assert.throws(() => empty.push(id, 0, inspect), { code: "memory-limit" });
  assert.throws(() => empty.insert(map, 0, 1, inspect), { code: "memory-limit" });
  assert.deepEqual(usage(empty), [0, 0, 0, 0, 0, 0]);
  const s = storage(20, 5);
  s.reserve(4);
  s.push(list, 11, inspect);
  assert.deepEqual(usage(s), [13, 13, 4, 1, 0, 0]);
  // Final 17 bytes would fit. The additional 8-byte allocation first needs 21.
  assert.throws(() => s.push(list, 12, inspect), { code: "memory-limit" });
  assert.throws(() => s.reserve(8), { code: "memory-limit" });
  assert.throws(() => s.free(5), RangeError);
  assert.deepEqual(usage(s), [13, 13, 4, 1, 0, 0]);
  s.free(1);
  s.check(8);
  assert.equal(s.liveBytes, 12);
  s.push(list, 12, inspect);
  assert.deepEqual(usage(s), [16, 20, 8, 2, 0, 0]);
  assert.equal(s.item(list, 0, inspect), 11);
  s.free(3);
  s.pop(list, inspect);
  assert.equal(s.liveBytes, 13);
  s.release(list, inspect);
  s.release(list, inspect);
  assert.deepEqual(usage(s), [5, 20, 0, 0, 0, 0]);
  assert.throws(() => s.free(1), RangeError);
});

test("integer lists and byte text preserve boundaries, reject invalid indexes and never coerce", () => {
  const s = storage();
  for (const [id, values] of [[list, [-2147483648, 2147483647, -0]], [text, [255, 0, 128]]]) {
    assert.throws(() => s.pop(id, inspect), { code: "bounds" });
    values.forEach(v => s.push(id, v, inspect));
    values.forEach((v, i) => assert.equal(s.item(id, i, inspect), v || 0));
    for (const at of [-1, values.length]) assert.throws(() => s.item(id, at, inspect), { code: "bounds" });
  }
  for (const value of [-1, 256]) assert.throws(() => s.push(text, value, inspect), { code: "byte" });
  for (const value of [-2147483649, 2147483648, 0.25, "0", true, NaN, Infinity]) {
    for (const action of [() => s.push(list, value, inspect), () => s.insert(map, value, 0, inspect),
      () => s.insert(map, 0, value, inspect), () => s.item(text, value, inspect)]) {
      assert.throws(action, { code: "overflow" });
    }
  }
  assert.deepEqual(usage(s), [20, 24, 20, 3, 3, 0]);
});

test("maps use adjacent Int pairs, charge bounded scans, upsert in place and move the last pair on removal", () => {
  const s = storage(48);
  const keys = [-2147483648, 2147483647, 0, 1];
  for (const [i, key] of keys.entries()) s.insert(map, key, keys[3 - i], inspect);
  assert.deepEqual(usage(s), [32, 48, 32, 0, 0, 4]);
  for (const [i, key] of keys.entries()) {
    assert.throws(() => s.contains(map, key, budget(4)), { code: "work-limit" });
    assert.equal(s.contains(map, key, budget(5)), true);
    assert.equal(s.item(map, key, budget(5)), keys[3 - i]);
  }
  assert.throws(() => s.insert(map, 2, 3, inspect), { code: "memory-limit" });
  assert.throws(() => s.insert(map, 0, 8, budget(4)), { code: "work-limit" });
  assert.equal(s.item(map, 0, inspect), 2147483647);
  s.insert(map, -0, 8, budget(5));
  assert.throws(() => s.remove(map, keys[0], budget(6)), { code: "work-limit" });
  assert.equal(s.item(map, keys[0], inspect), 1);
  s.remove(map, keys[0], budget(7));
  assert.equal(s.item(map, 1, inspect), -2147483648);
  assert.equal(s.item(map, 0, inspect), 8);
  assert.equal(s.contains(map, keys[0], inspect), false);
  assert.throws(() => s.item(map, keys[0], inspect), { code: "missing-key" });
  assert.throws(() => s.remove(map, keys[0], inspect), { code: "missing-key" });
  assert.deepEqual(usage(s), [32, 48, 32, 0, 0, 3]);
  s.insert(map, 2, 3, budget(5));
  s.remove(map, 2, budget(5));
  assert.equal(s.contains(map, 2, inspect), false);
});

test("work refusal precedes mutations and expensive allocations, followed by exact-cost recovery", () => {
  const s = storage();
  for (const [cost, run] of [
    [2, pay => s.push(list, 1, pay)], [4, pay => s.push(list, 2, pay)],
    [7, pay => s.push(list, 3, pay)], [1, pay => s.pop(list, pay)],
    [4, pay => s.insert(map, 4, 12, pay)], [9, pay => s.insert(map, 5, 13, pay)],
    [1, pay => s.release(list, pay)], [1, pay => s.release(map, pay)],
  ]) {
    const before = usage(s);
    assert.throws(() => run(budget(cost - 1)), { code: "work-limit" });
    assert.deepEqual(usage(s), before);
    run(budget(cost));
    assert.notDeepEqual(usage(s), before);
  }
  assert.equal(s.liveBytes, 0);
});

test("checkpoint budgets cover spare capacity, copying declarations and all typed slots independently", () => {
  const raw = structuredClone(declarations);
  const s = new Storage(raw, 64, 2);
  raw[list].kind = "Text";
  s.reserve(6);
  for (const n of [-1, 2, 3]) s.push(list, n, inspect);
  s.pop(list, inspect);
  s.push(text, 250, inspect);
  s.insert(map, 1, 3, inspect);
  assert.deepEqual(usage(s), [33, 33, 25, 2, 1, 1]);
  assert.throws(() => s.copy(24, budget(0)), { code: "checkpoint-limit" });
  assert.throws(() => s.copy(25, budget(9)), { code: "work-limit" });
  const copy = s.copy(25, budget(10));
  assert.deepEqual(usage(copy), usage(s));
  s.push(list, 33, budget(1));
  copy.push(list, 4, budget(1));
  s.pop(text, inspect);
  s.push(text, 128, inspect);
  copy.insert(map, 1, -1, inspect);
  assert.equal(s.item(list, 2, inspect), 33);
  assert.equal(copy.item(list, 2, inspect), 4);
  assert.equal(copy.item(text, 0, inspect), 250);
  assert.equal(s.item(map, 1, inspect), 3);
  for (const id of [list, text, map]) s.release(id, inspect);
  s.free(6);
  assert.deepEqual(usage(s), [2, 33, 0, 0, 0, 0]);
  assert.deepEqual(usage(copy), [33, 33, 25, 3, 1, 1]);
  copy.free(6);
  assert.equal(copy.item(map, 1, inspect), -1);
});

test("typed allocation refusal leaves live state intact and byte or work refusal never invokes allocation", t => {
  const s = storage(12);
  s.push(list, 7, inspect);
  const mock = t.mock.method(globalThis, "Int32Array", function () { throw new RangeError("allocation refused"); });
  try {
    assert.throws(() => s.copy(3, inspect), { code: "checkpoint-limit" });
    assert.throws(() => s.push(list, 8, budget(3)), { code: "work-limit" });
    s.reserve(1);
    assert.throws(() => s.push(list, 8, inspect), { code: "memory-limit" });
    s.free(1);
    assert.equal(mock.mock.callCount(), 0);
    assert.throws(() => s.push(list, 8, inspect), { code: "memory-limit" });
    assert.throws(() => s.copy(4, inspect), { code: "memory-limit" });
    assert.equal(mock.mock.callCount(), 2);
  } finally {
    mock.mock.restore();
  }
  assert.deepEqual(usage(s), [4, 5, 4, 1, 0, 0]);
  s.push(list, 8, inspect);
  assert.equal(s.item(list, 0, inspect), 7);
  assert.equal(s.item(list, 1, inspect), 8);
});

test("repeated growth and release reuse the same guest quota for every kind", () => {
  const s = storage(768);
  for (let round = 0; round < 16; round++) {
    for (const [id, width] of [[list, 4], [text, 1], [map, 8]]) {
      for (let i = 0; i < 64; i++) {
        if (id === map) s.insert(id, i, i + round, inspect);
        else s.push(id, i + round, inspect);
      }
      assert.equal(s.bufferBytes, 64 * width);
      for (let i = 0; i < 64; i++) assert.equal(s.item(id, i, inspect), i + round);
      s.release(id, inspect);
      assert.equal(s.liveBytes, 0);
    }
  }
  assert.equal(s.peakBytes, 768);
});

test("invalid sizes, buffer IDs, kinds and operations cannot corrupt accounting", () => {
  const s = storage();
  for (const n of [-1, 1.1, Infinity, NaN, "0", null, 2 ** 31]) {
    for (const action of [() => storage(n), () => storage(1, n), () => s.copy(n, inspect),
      () => s.check(n), () => s.reserve(n), () => s.free(n), () => s.used(n, inspect)]) {
      assert.throws(action, RangeError);
    }
  }
  assert.throws(() => s.used(3, inspect), RangeError);
  assert.throws(() => new Storage(new Array(jobLimits().metadata + 1), 0, 0), RangeError);
  assert.throws(() => new Storage([{ name: "bad", kind: "Set" }], 0, 0), TypeError);
  for (const action of [() => s.pop(map, inspect), () => s.push(map, 0, inspect),
    () => s.remove(text, 0, inspect), () => s.insert(list, 0, 1, inspect), () => s.contains(list, 0, inspect)]) {
    assert.throws(action, TypeError);
  }
  assert.deepEqual(usage(s), [0, 0, 0, 0, 0, 0]);
});
