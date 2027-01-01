import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { backrooms, createSession, run, standalone } from "voidic";

const example = name => readFileSync(new URL(`../examples/${name}.vic`, import.meta.url), "utf8");
const library = example("scoring");
const score = example("score");
const compare = example("compare");
const inputs = { ratings: [1000], delays: [3] };

test("a first PRINT grows into two scoring sheets on both profiles", () => {
  const short = "PRINT (+ 2 3)";
  for (const profile of [backrooms, standalone]) {
    const author = createSession({ source: short, library, profile });
    assert.equal(author.view().layout, "simple");
    assert.deepEqual(author.run().view.output, ["message: 5"]);
    author.setLayout("full");
    const expanded = author.view().source;
    assert.notEqual(expanded, short);
    assert.equal(author.view().draft, short);
    assert.deepEqual(run(expanded, {}, "", profile).lines, ["message: 5"]);
    for (const invalid of [short, expanded]) {
      const refusal = run(invalid.replace("(+ 2 3)", "(+ 2 TRUE)"), {}, "", profile);
      assert.equal(refusal.ok, false);
      assert.match(refusal.lines[0], /^E_TYPE/);
    }

    author.edit(score);
    assert.deepEqual(author.run(inputs).view.output, ["score: 0.500"]);
    assert.deepEqual(run(score, { ratings: [100], delays: [4] }, library, profile).lines, ["score: 0.000"]);
    author.undo();
    assert.equal(author.view().draft, short);
    author.redo();
    assert.equal(author.view().draft, score);
    author.edit(compare);
    assert.deepEqual(author.run().view.output, ["first: 0.500", "second: 0.656"]);
    const invalid = run(score, { ...inputs, ratings: [-1] }, library, profile);
    assert.equal(invalid.ok, false);
    assert.deepEqual(invalid.lines, ["E_REQUIRES · Library line 5:12 · REQUIRES failed in weighted."]);
  }
});

test("a scoring session steps into two library frames and replays a paused checkpoint", () => {
  for (const profile of [backrooms, standalone]) {
    const author = createSession({ source: score, library, profile });
    author.setBreakpoints([{ line: 16, library: true }]);
    const caller = author.run(inputs).view;
    assert.deepEqual(caller.stack, [
      { name: "main", line: 8 },
      { name: "route_score", line: 16, library: true },
    ]);
    const nested = author.stepIn();
    assert.deepEqual(nested.stack, [...caller.stack, { name: "weighted", line: 5, library: true }]);
    const restore = author.checkpoint();
    const broken = score.replace("delays[0]", "delays[");
    author.edit(broken);
    const editing = author.view();
    assert.ok(editing.diagnostic);
    author.setLayout("full");
    assert.deepEqual(author.view(), { ...editing, layout: "full" });
    assert.deepEqual(author.stepOut().stack, [
      caller.stack[0], { name: "route_score", line: 17, library: true },
    ]);
    const finished = author.resume();
    assert.equal(finished.done, true);
    assert.deepEqual(finished.output, ["score: 0.500"]);
    assert.deepEqual(restore(), nested);
    assert.deepEqual(author.resume(), finished);
  }
});
