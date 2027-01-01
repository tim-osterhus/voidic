/** Optional station compatibility rules. No devices, storage I/O or language limits. */
const stock = {
  reception: { ram: 2048, budget: 4096, storage: 8192 },
  intake: { ram: 8192, budget: 32768, storage: 24576 },
  manila: { ram: 65536, budget: 262144, storage: 98304 },
};
export type Station = keyof typeof stock;
export type Card = Exclude<Station, "manila">;
type Settings = {
  stock?: { [S in Station]?: Partial<typeof stock[S]> };
  diskBytes?: number;
  background?: number;
};

const ramCard = 6144, cpuFactor = 4, background = 8192;

function checkKeys(value: object, keys: string[]) {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TypeError("Expected plain station settings.");
  }
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !keys.includes(key) || !field.enumerable || field.value === undefined) {
      throw new TypeError(`Invalid station setting ${String(key)}.`);
    }
  }
}

function capacity(value: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError("Invalid station capacity.");
  return value;
}

/** Host settings in bytes and VM work units. Neither fitting a card nor changing a
 * station can raise the maximum per background call. */
class StationLimits {
  readonly version = 1;
  readonly ramCard = ramCard;
  readonly cpuFactor = cpuFactor;
  readonly alarm = 4096;
  readonly diskBytes: number;
  readonly background: number;
  readonly stock;
  #valid = true;

  constructor(settings: Settings) {
    checkKeys(settings, ["stock", "diskBytes", "background"]);
    const { stock: overrides = {}, diskBytes = 16384, background: cap = background } = settings;
    checkKeys(overrides, Object.keys(stock));
    function base(site: Station) {
      const change = overrides[site] === undefined ? {} : overrides[site];
      checkKeys(change, Object.keys(stock[site]));
      const { ram, budget, storage } = { ...stock[site], ...change };
      return Object.freeze({
        ram: capacity(ram, Number.MAX_SAFE_INTEGER - ramCard),
        budget: capacity(budget, Math.floor(Number.MAX_SAFE_INTEGER / cpuFactor)),
        storage: capacity(storage),
      });
    }
    this.diskBytes = capacity(diskBytes);
    this.background = capacity(cap, background);
    this.stock = Object.freeze({ reception: base("reception"), intake: base("intake"), manila: base("manila") });
    Object.freeze(this);
  }

  static check(rules: StationLimits) {
    if (!rules || typeof rules !== "object" || !(#valid in rules)) throw new TypeError("Expected validated station limits.");
  }
}

export type { StationLimits };
export const createStationLimits = (settings: Settings = {}) => new StationLimits(settings);
export const stationLimits = createStationLimits();

export function stationCapacity(site: Station, card?: Card, rules = stationLimits) {
  StationLimits.check(rules);
  if (typeof site !== "string" || !Object.hasOwn(rules.stock, site)
    || card !== undefined && (site === "manila" || card !== "reception" && card !== "intake")) {
    throw new RangeError("Invalid station or card.");
  }
  const { ram, budget, storage } = rules.stock[site];
  return {
    ram: ram + (card === "reception" ? rules.ramCard : 0),
    budget: budget * (card === "intake" ? rules.cpuFactor : 1),
    storage,
  };
}

export function jobBudget(stationBudget: number, background: boolean, rules = stationLimits) {
  StationLimits.check(rules);
  if (typeof background !== "boolean") throw new TypeError("Expected a background flag.");
  capacity(stationBudget);
  return background ? Math.min(stationBudget, rules.background) : stationBudget;
}
