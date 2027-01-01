import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { prove, verify } from "../proof/run.mjs";

const proofNode = "v24.15.0";
const isProofNode = process.version === proofNode;
const proofTest = (name, run) => test(name, { skip: !isProofNode && `Proof replay requires Node ${proofNode}` }, run);
const read = name => readFileSync(new URL(`../proof/examples/${name}`, import.meta.url));
const env = read("rules.env");
const variants = isProofNode ? ["original", "commuted"] : [];
const fixtures = variants.map(name => {
  const input = { source: read(`${name}.vic`), claim: read(`${name}.claim`), env };
  const production = { ...input, proof: read(`${name}.vic.pf`) };
  const result = prove(production);
  return { production, result, replay: { ...input, cert: result.certificate } };
});
const [original, commuted] = fixtures;

function edit(bytes, from, to) {
  const input = bytes.toString("ascii");
  assert.ok(input.includes(from));
  return Buffer.from(input.replace(from, to), "ascii");
}

function changeWord(certificate, index, value) {
  const changed = Buffer.from(certificate);
  changed.writeInt32LE(value, index * 4);
  return changed;
}

proofTest("both support variants reproduce and replay their 160-byte certificates", () => {
  assert.equal(original.result.binding.cert, "2e85538edd77f345132f9020a38c2c94e696492096f7b0cfe5a3551a9a3c360f");
  assert.notEqual(original.result.binding.cert, commuted.result.binding.cert);
  for (const { result, replay } of fixtures) {
    assert.equal(result.status, "verified");
    assert.equal(result.scope, "support-kernel/1");
    assert.equal(result.binding.node, proofNode);
    assert.equal(result.binding.package, "0.5.0");
    assert.equal(replay.cert.length, 160);
    const checked = verify(replay);
    assert.equal(checked.status, "verified");
    assert.equal(checked.scope, result.scope);
    for (const [field, bytes] of Object.entries(replay)) {
      assert.equal(checked.binding[field], hash("sha256", bytes));
      assert.equal(checked.binding[field], result.binding[field]);
    }
    assert.deepEqual(checked.work.checker, result.work.checker);
    assert.ok(checked.work.checker.steps > 0);
    assert.ok(checked.work.checker.steps <= checked.work.checker.worst);
    assert.ok(result.work.producer.steps > 0);
    assert.ok(result.work.producer.steps <= result.work.producer.worst);
    assert.deepEqual(Object.keys(checked.work).sort(), ["checker", "target"]);
    assert.equal(Object.hasOwn(checked, "certificate"), false);
    assert.equal(Object.hasOwn(checked.binding, "producer"), false);
    assert.equal(Object.hasOwn(checked.binding, "proof"), false);
  }
});

proofTest("replay rejects crossed source, claim, and certificate inputs", () => {
  for (const [target, other] of [[original, commuted], [commuted, original]]) {
    for (const field of ["source", "claim", "cert"]) {
      const reason = field === "claim" ? 5 : 4;
      assert.throws(() => verify({ ...target.replay, [field]: other.replay[field] }),
        { stage: "checker", message: `checker: Guest reason ${reason}` });
    }
  }
});

proofTest("replay binds source spelling, exact claim and rule bytes, and certificate length", () => {
  const input = original.replay;
  assert.throws(() => verify({ ...input, source: edit(input.source, "EXPORT support", "EXPORT SUPPORT") }),
    { stage: "target" });
  assert.throws(() => verify({ ...input, claim: edit(input.claim, "budget:Nat", "budget:Int") }),
    { stage: "checker", message: "checker: Guest reason 2" });
  assert.throws(() => verify({ ...input, env: edit(env, "axioms:none", "axioms:free") }),
    { stage: "checker", message: "checker: Guest reason 3" });
  assert.throws(() => verify({ ...input, env: env.subarray(0, -1) }), { stage: "checker" });
  for (const cert of [input.cert.subarray(1), Buffer.concat([input.cert, Buffer.alloc(1)])]) {
    assert.throws(() => verify({ ...input, cert }), { stage: "input" });
  }
  assert.throws(() => verify({ ...input, proof: original.production.proof }), { stage: "input" });
});

proofTest("the solver derives bounds at the quotient change and last signed sum", () => {
  const { production, replay } = original;
  for (const [product, sum, quotient] of [[10049, 10099, 100], [10050, 10100, 101], [2147483597, 2147483647, 21474836]]) {
    const proof = edit(production.proof, "0 10000)", `0 ${product})`);
    const { certificate: cert } = prove({ ...production, proof });
    const bounds = [32, 33, 34, 35].map(index => cert.readInt32LE(index * 4));
    assert.deepEqual(bounds, [7, product, sum, quotient]);
    assert.equal(verify({ ...replay, cert }).status, "verified");
  }
  for (const [cap, reason] of [["9999", 41], ["2147483598", 44], ["010000", 20]]) {
    const proof = edit(production.proof, "0 10000)", `0 ${cap})`);
    assert.throws(() => prove({ ...production, proof }),
      { stage: "producer", message: `producer: Guest reason ${reason}` });
  }
});

proofTest("the checker accepts slack and refuses invalid trace, cap, and rounding records", () => {
  const { replay } = original;
  assert.equal(verify({ ...replay, cert: changeWord(replay.cert, 35, 101) }).status, "verified");
  for (const [index, value, reason] of [
    [0, 1, 5], [14, 1, 4], [32, 8, 7], [33, 9999, 7], [33, 2147483598, 7],
    [34, 10049, 7], [35, 99, 7], [37, -51, 6], [37, -49, 6], [38, 48, 6], [38, 50, 6], [39, 101, 6],
  ]) {
    const cert = changeWord(replay.cert, index, value);
    assert.throws(() => verify({ ...replay, cert }),
      { stage: "checker", message: `checker: Guest reason ${reason}` });
  }
});

proofTest("proof grammar requires the reviewed goals and tactic sequence", () => {
  const { production } = original;
  const auto = edit(production.proof, "ARITHMETIC", "AUTO");
  assert.deepEqual(prove({ ...production, proof: auto }).certificate, original.replay.cert);
  for (const [from, to, reason] of [
    ["(<= 7 budget)", "(<= 6 budget)", 7], ["EXECUTE Check.run", "EXECUTE Score.run", 21],
    ["ARITHMETIC", "sorry", 22], ["    ARITHMETIC\n", "", 25],
  ]) {
    assert.throws(() => prove({ ...production, proof: edit(production.proof, from, to) }),
      { stage: "producer", message: `producer: Guest reason ${reason}` });
  }
});
