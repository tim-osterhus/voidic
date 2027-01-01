import { readFileSync } from "node:fs";
import { openTape, print, standalone } from "voidic";

const source = readFileSync(new URL("events.vic", import.meta.url), "utf8");
const opened = openTape(source, {}, "", undefined, standalone);
if ("error" in opened) throw new Error(opened.error);
const { tape } = opened;

function show(label, tape, view, expected) {
  if (view.status !== expected) throw new Error(view.error ?? `Expected ${expected}, got ${view.status}.`);
  console.log(`${label}: ${view.status}`);
  for (const event of tape.drain()) console.log(print(event));
}

show("Ready", tape, tape.slice(32), "waiting");
show("Paused", tape, tape.slice(1, [65, 66, 65]), "suspended");
const checkpoint = tape.checkpoint();
show("Original", tape, tape.slice(128), "waiting");
const restored = checkpoint();
checkpoint.release();
show("Restored", restored, restored.slice(128), "waiting");
show("Stopped", restored, restored.slice(32, [-1]), "done");
