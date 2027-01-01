#!/usr/bin/env node
import { closeSync, openSync, readSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { isatty } from "node:tty";
import { perform } from "../cli/engine.mjs";
import metadata from "../package.json" with { type: "json" };

const help = `voidic ${metadata.version} — run Voidic programs on the bounded VM

  voidic run FILE [--input DATA] [--save REPORT]
  voidic check FILE
  voidic debug FILE [--input DATA] [--break LINE]
                    [--steps N | [--step-in N] [--step-out N]]
  voidic build FILE --out FILE.vit
  voidic --help | --version

All commands accept --profile standalone|manila|reception|intake.
Use .vic or legacy .void source with an optional --library FILE.
Sources default to standalone. Run, check and debug also accept a built
.vit with its own library and target.

For input ports, pipe one UTF-8 JSON object of named arrays to stdin.
Standalone also allows --input instead of stdin and --save to copy run
output to a new text file. Stations use stdin and stdout only for data.
Each input is limited to 8 MiB. --save and --out never replace files.

Debug pauses at the first executable sheet statement at or after LINE (from 1).
Step counts start at that stop or at entry. The whole command shares one VM work
budget and stops early on completion, failure or an unavailable host event.
--steps N takes N source steps, stepping over calls.
--step-in N takes N source steps, entering calls.
--step-out N runs to the caller N times, starting after any --step-in steps.
Stepping out from entry and debugging with no breakpoint or step options both
run until the program finishes, faults or waits.

RECEIVE uses host events. Use the portable tape API to supply those events,
renew work in slices and drain output from a continuing job.
`;

const options = {
  run: ["input", "save"],
  check: [],
  debug: ["input", "break", "steps", "step-in", "step-out"],
  build: ["out"],
};

function usage(message) {
  throw new Error(`${message} See voidic --help.`);
}

function parse([command, filename, ...args]) {
  if (!Object.hasOwn(options, command)) usage("Expected run, check, debug or build.");
  if (!filename || filename.startsWith("-")) usage(`Expected a file after ${command}.`);
  const allowed = ["profile", "library", ...options[command]];
  const flags = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1], key = flag.slice(2);
    if (!flag.startsWith("--") || !allowed.includes(key)) usage(`Unexpected argument for ${command}: ${flag}.`);
    if (Object.hasOwn(flags, key)) usage(`Repeated option ${flag}.`);
    if (!value || value.startsWith("-")) usage(`Expected a value for ${flag}.`);
    flags[key] = value;
  }
  if (flags.profile && !["standalone", "manila", "reception", "intake"].includes(flags.profile)) {
    usage(`Unknown profile ${flags.profile}.`);
  }
  const source = /\.(vic|void)$/i;
  if (!source.test(filename) && !(command !== "build" && /\.vit$/i.test(filename))) {
    usage(command === "build" ? "Build requires .vic or .void source." : "Expected a .vic, .void or .vit file.");
  }
  if (flags.library && (!source.test(filename) || !source.test(flags.library))) {
    usage("--library requires .vic or .void files for both source and library.");
  }
  if (command === "build" && !/\.vit$/i.test(flags.out ?? "")) usage("Build requires --out FILE.vit.");
  const output = flags.out ?? flags.save;
  if (output && process.platform === "win32" && basename(resolve(output)).includes(":")) {
    usage("Choose a new output file, not a Windows data stream.");
  }
  if (flags.save) {
    // Windows ignores trailing spaces and dots in ordinary path components.
    const name = basename(resolve(flags.save)).replace(/[ .]+$/, "");
    if (/\.(vic|void|vit|pf|proof|cert)$|^voidic\.toml$/i.test(name)) {
      usage("--save requires a text report path such as report.txt. Source, tape and proof names are reserved.");
    }
  }
  if (flags.steps !== undefined && (flags["step-in"] !== undefined || flags["step-out"] !== undefined)) {
    usage("--steps cannot be combined with --step-in or --step-out.");
  }
  for (const key of ["break", "steps", "step-in", "step-out"]) {
    if (!flags[key]) continue;
    if (!/^\d+$/.test(flags[key]) || !Number.isSafeInteger(Number(flags[key])) || (key === "break" && !Number(flags[key]))) {
      usage(`Expected a ${key === "break" ? "positive" : "nonnegative"} integer for --${key}.`);
    }
    flags[key] = Number(flags[key]);
  }
  return { command, filename, flags };
}

const maxBytes = 8 * 1024 * 1024;

function readText(file) {
  const label = file ?? "stdin";
  if (file && !statSync(file).isFile()) throw new Error(`${file} is not a regular file.`);
  if (!file && isatty(0)) throw new Error("Pipe JSON input on stdin or use --input with standalone.");
  const fd = file ? openSync(file, "r") : 0;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunk = Buffer.allocUnsafe(65536);
    let size = 0, text = "";
    for (;;) {
      const count = readSync(fd, chunk);
      if (!count) return text + decoder.decode();
      size += count;
      if (size > maxBytes) throw new Error(`${label} exceeds 8 MiB.`);
      text += decoder.decode(chunk.subarray(0, count), { stream: true });
    }
  } catch (error) {
    if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") throw new Error(`${label} is not valid UTF-8.`);
    throw error;
  } finally {
    if (file) closeSync(fd);
  }
}

function main(args) {
  if (args.length === 1 && args[0] === "--help") return { stdout: help, status: 0 };
  if (args.length === 1 && args[0] === "--version") return { stdout: `voidic ${metadata.version}\n`, status: 0 };
  const { command, filename, flags } = parse(args);
  const desktop = flags.input || flags.save;
  if (desktop && flags.profile && flags.profile !== "standalone") {
    return { status: 1, stderr: `voidic: E_PROFILE · --input and --save require standalone. Use stdin and stdout on ${flags.profile}.\n` };
  }
  const result = perform({
    command, filename, text: readText(filename),
    libraryName: flags.library, library: flags.library && readText(flags.library),
    // Require a matching target before a tape can request input or run.
    profile: desktop ? "standalone" : flags.profile,
    input: () => readText(flags.input), breakLine: flags.break, steps: flags.steps,
    stepIn: flags["step-in"], stepOut: flags["step-out"],
  });
  if (result.status === 0) {
    if (flags.out) {
      if (Buffer.byteLength(result.artifact) > maxBytes) throw new Error("Voidtape exceeds 8 MiB.");
      writeFileSync(flags.out, result.artifact, { flag: "wx" });
    }
    if (flags.save) writeFileSync(flags.save, result.stdout, { flag: "wx" });
  }
  return result;
}

function fail(error) {
  process.exitCode = 2;
  process.stderr.write(`voidic: ${error.message}\n`);
}

process.stdout.on("error", fail);
process.stderr.on("error", () => { process.exitCode = 2; });
try {
  const { status, stdout, stderr } = main(process.argv.slice(2));
  process.exitCode = status;
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
} catch (error) {
  fail(error);
}
