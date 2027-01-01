import { limits, type Limits, type Meter } from "./meter.ts";

export type Cost = Pick<Meter, "work" | "nodes">;

/** Near a limit, run the original pass so it stops (and charges) at exactly the right token. */
export function reuse(meter: Meter, cost: Cost) {
  const { limits } = meter.profile;
  if (meter.work + cost.work > limits.compile || meter.nodes + cost.nodes > limits.nodes) return false;
  meter.charge(cost.work);
  meter.nodes += cost.nodes;
  return true;
}

/** Keep at least one full sheet and library resident, even while replacing a previous pair. */
export const unitCapacity = (bounds: Limits) => 4 * bounds.units;
export function remember<K, V>(map: Map<K, V>, key: K, value: V, capacity = unitCapacity(limits)) {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value!);
}
