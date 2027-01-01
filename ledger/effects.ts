import type { Entry, Item } from "./front.ts";
import { backrooms, checkProfile, LedgerError, type Meter, type Profile } from "./meter.ts";

export const services = Object.freeze(["CLOCK", "DISK", "SENSORS", "NETWORK", "SCHEDULER"]);

/** The station prepares declared inputs before running. Even an unused port needs its service. */
function requests(entry: Entry, profile: Profile) {
  const needed = new Map<string, Item<string>>();
  // Standalone hosts supply ordinary named ports. No spelling grants or requires a device.
  if (checkProfile(profile).target === "standalone") return needed;
  for (const port of entry.params) {
    const key = port.name.toLowerCase();
    if (key === "clock") needed.set("CLOCK", port);
    else if (/^(read|disk|chunk)_/.test(key)) needed.set("DISK", port);
    else if (/^(event|station|device|trust|fresh|distance|ticks|signal)$/.test(key)) needed.set("SENSORS", port);
    else if (key === "board" || key === "readings") needed.set("NETWORK", port);
    else if (key === "timer" || key === "carry") needed.set("SCHEDULER", port);
  }
  for (const tag of entry.yields) {
    const key = tag.name.toLowerCase();
    if (/^(write|copy)_/.test(key)) needed.set("DISK", tag);
    if (key === "send" || key === "alarm" || key === "probe") needed.set("NETWORK", tag);
    if (key === "probe") needed.set("SENSORS", tag);
    if (key === "carry") needed.set("SCHEDULER", tag);
  }
  return needed;
}

export function requiredEffects(entry: Entry, profile = backrooms): string[] {
  const needed = requests(entry, profile);
  return services.filter(name => needed.has(name));
}

/** A declaration limits the interface. It never grants access to a device. */
export function checkEffects(entry: Entry, meter: Meter) {
  if (!entry.services) return;
  meter.charge(entry.params.length + entry.yields.length);
  for (const [name, item] of requests(entry, meter.profile)) {
    if (!entry.services.includes(name)) throw new LedgerError("effect", `${item.name} needs ${name}. Add it to USING.`, item);
  }
}
