import { readFileSync } from "node:fs";
import { run, standalone } from "voidic";

const sheet = readFileSync(new URL("route.vic", import.meta.url), "utf8");
const inputs = JSON.parse(readFileSync(new URL("trip.json", import.meta.url), "utf8"));
const result = run(sheet, inputs, "", standalone);

console.log(result.lines.join("\n"));
process.exitCode = result.ok ? 0 : 1;
