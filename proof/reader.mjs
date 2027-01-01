import { isDeepStrictEqual } from "node:util";

// The compact tape omits this metadata. Compare the complete remaining object,
// including all source positions, to the reviewed bounded Check.run layout.
const layout = {
  entry: "run",
  inputs: [{ name: "trust", byte: false, line: 11 }, { name: "fresh", byte: false, line: 11 }],
  outputs: [{ name: "support", type: "Int" }],
  registers: Array.from({ length: 5 }, () => ({ type: "Int" })),
  scratch: 0, locals: [], refs: [], texts: [], cells: [], memory: 0,
  worst: 7, work: 636,
  code: [
    { line: 14, stops: [14] }, { line: 14 },
    { line: 4, stops: [4] }, { line: 4 }, { line: 4 },
    { line: 14 }, { line: 15, stops: [15] },
  ],
};
const ops = ["read", "mul", "add", "div", "emit", "halt"];

export function readProgram({ constants, code, ...metadata }) {
  metadata.code = code.map(({ op, a, b, c, ...location }) => location);
  if (!isDeepStrictEqual(metadata, layout) || constants.length !== 3) {
    throw new Error("Unsupported Check.run layout");
  }
  const tape = [...constants];
  for (const { op, a, b, c } of code) {
    const tag = ops.indexOf(op) + 1;
    if (!tag) throw new Error("Unsupported instruction");
    tape.push(tag, a, b, c);
  }
  if (!tape.every(n => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647)) {
    throw new Error("Expected signed 32-bit program words");
  }
  return tape;
}
