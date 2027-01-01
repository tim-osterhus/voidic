// Voidic proof command. Trust this host, Node and a stable local installation.
import { hash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";

const require = createRequire(import.meta.url);
const manifest = "a9485d8c5e714dd3323387eb5cbef7112acc2e624fade1c14ccbde31abcbc573";
const sha = bytes => hash("sha256", bytes);
const limits = { source: 391, claim: 167, env: 171, proof: 814, cert: 160 };
const fields = producing => ["source", "claim", "env", producing ? "proof" : "cert"];
function expect(condition, message) {
  if (!condition) throw new Error(message);
}
function stage(name, action) {
  try {
    return action();
  } catch (error) {
    throw Object.assign(new Error(`${name}: ${error.message}`, { cause: error }), { stage: name });
  }
}

// Reject streams before opening them. Check the handle again and probe one
// byte past the observed size, so even a growing file cannot grow our buffer.
function read(path, max) {
  expect(statSync(path).isFile(), "Expected a regular file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    expect(file.isFile() && file.size <= max, `Expected a regular file of at most ${max} bytes`);
    const bytes = Buffer.alloc(file.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset);
      if (!n) break;
      offset += n;
    }
    expect(offset === file.size, "Input length changed while reading");
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function pinned(path, digest) {
  const bytes = read(new URL(path, import.meta.url), 65536);
  expect(sha(bytes) === digest, `Pin mismatch for ${path}`);
  return bytes;
}
function bootstrap(producing) {
  const pins = JSON.parse(pinned("pins.json", manifest).toString());
  expect(process.version === pins.node, `Requires Node ${pins.node}`);
  for (const [file, digest] of Object.entries(pins.modules)) {
    pinned("../" + file, digest);
  }
  pinned("reader.mjs", pins.reader);
  const checker = pinned("check.vic", pins.checker);
  const producer = producing && pinned("produce.vic", pins.producer);
  // Resolve only after checking the entire fixed import graph.
  const { readProgram } = require("./reader.mjs");
  return { pins, readProgram, checker, producer, vm: require("../index.ts") };
}

function snapshot(data, producing) {
  const names = fields(producing);
  expect(Reflect.ownKeys(data).length === names.length, `Expected only ${names.join(", ")}`);
  return Object.fromEntries(names.map(name => {
    const value = Object.getOwnPropertyDescriptor(data, name)?.value;
    expect(Buffer.isBuffer(value), `Expected a Buffer for ${name}`);
    expect(value.length <= limits[name], `${name} exceeds ${limits[name]} bytes`);
    if (name === "cert") expect(value.length === 160, "Expected a 160-byte certificate");
    return [name, Buffer.from(value)];
  }));
}

// Both reviewed sheets have finite ranks. execute runs once to HALT or a fault.
function guest(vm, sheet, ports, work) {
  const program = vm.compile(sheet.toString(), new vm.Meter(vm.standalone));
  expect(!program.dynamic && Number.isSafeInteger(program.worst) && program.worst <= vm.standalone.limits.steps,
    "Expected a statically bounded guest");
  const inputs = vm.copyInputs(program, name => ({ values: ports[name] }), "");
  const { events, steps, fault } = vm.execute(program, inputs);
  if (fault) throw new Error(vm.report(fault));
  expect(steps > 0 && steps <= program.worst, "Invalid execution work");
  Object.assign(work, { compile: program.work, worst: program.worst, steps });
  if (events.length === 1 && events[0].tag === "reason") throw new Error(`Guest reason ${events[0].value}`);
  return events;
}

function replay(data, producing) {
  const { source, claim, env, proof, cert } = stage("input", () => snapshot(data, producing));
  const { pins, vm, readProgram, checker, producer } = stage("bootstrap", () => bootstrap(producing));
  const binding = {
    node: pins.node, package: pins.package, pins: manifest, reader: pins.reader, checker: pins.checker,
    source: sha(source), claim: sha(claim), env: sha(env),
  };
  const work = {};
  const tape = stage("target", () => {
    // Both complete source forms pin the same declarations and definition
    // versions. Neither digest determines the claim or supplies any row.
    expect(pins.sources.includes(binding.source), "Unsupported source");
    const program = vm.compile(source.toString(), new vm.Meter(vm.backrooms));
    work.target = { compile: program.work, worst: program.worst };
    return readProgram(program);
  });
  const ports = { tape, claim: [...claim], env: [...env] };
  const certificate = producing ? stage("producer", () => {
    Object.assign(binding, { producer: pins.producer, proof: sha(proof) });
    const events = guest(vm, producer, { ...ports, proof: [...proof] }, work.producer = {});
    expect(events.length === 40, "Expected 40 certificate words");
    const bytes = Buffer.alloc(160);
    events.forEach(({ tag, value }, i) => {
      expect(tag === "word" && Number.isInteger(value), "Expected an integer word");
      bytes.writeInt32LE(value, 4 * i);
    });
    return bytes;
  }) : cert;
  stage("checker", () => {
    const words = Array.from({ length: 40 }, (_, i) => certificate.readInt32LE(4 * i));
    const events = guest(vm, checker, { ...ports, cert: words }, work.checker = {});
    expect(isDeepStrictEqual(events, [{ tag: "valid", value: 1 }]), "Expected exactly one valid verdict");
  });
  binding.cert = sha(certificate);
  return { status: "verified", scope: "support-kernel/1", binding, work, ...(producing && { certificate }) };
}

export const prove = data => replay(data, true);
export const verify = data => replay(data, false);

function localPath(path) {
  expect(path && !path.startsWith("-"), "Expected an explicit local path");
  if (process.platform !== "win32") return;
  const local = path.replace(/^[a-z]:[\\/]/i, "");
  expect(!/^[\\/]{2}/.test(path) && !local.includes(":") &&
    !local.split(/[\\/]/).some(part => /^(?:con|aux|prn|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)),
  "Expected a local path without devices or streams");
}
function parse([command, ...args]) {
  expect(command === "prove" || command === "verify", "Expected prove or verify");
  const producing = command === "prove";
  const required = fields(producing);
  if (producing) required.push("out");
  const files = {};
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], path = args[i + 1], key = flag.slice(2);
    expect(flag.startsWith("--") && required.includes(key) && !Object.hasOwn(files, key),
      `Unexpected or repeated flag ${flag}`);
    localPath(path);
    files[key] = path;
  }
  for (const key of required) expect(Object.hasOwn(files, key), `Missing --${key}`);
  return { producing, files };
}
function save(path, certificate) {
  const fd = openSync(path, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, certificate);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
}
if (import.meta.main) {
  try {
    const { producing, files } = stage("arguments", () => parse(process.argv.slice(2)));
    const data = stage("input", () => Object.fromEntries(fields(producing).map(key =>
      [key, read(files[key], limits[key])])));
    const { certificate, ...result } = producing ? prove(data) : verify(data);
    if (producing) stage("output", () => save(files.out, certificate));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(JSON.stringify({ status: "refused", stage: error.stage, reason: error.message }));
    process.exitCode = 1;
  }
}
