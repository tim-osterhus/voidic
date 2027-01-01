/**
 * Links the units of a sheet, checks every routine and lowers the entry to an indexed tape.
 * The compiler resolves names and labels and inlines pure calls. Each tape row holds an operation,
 * up to three small integers and its source line.
 * Scalars live in registers. Lists, Bytes and records have fixed places in one block of cells, so
 * their size is known before a run and a bad position is a located fault.
 */
import { remember, reuse, unitCapacity, type Cost } from "./cache.ts";
import { checkEffects } from "./effects.ts";
import {
  parse, type Entry, type Expression, type ParseCache, type Pure, type RecordType, type Scalar, type Statement, type TypeName,
  type Unit, type Use,
} from "./front.ts";
import { backrooms, checkProfile, LedgerError, Meter, type Place } from "./meter.ts";
import { isCollection, rank, type Collection, type Loc, type Local, type Operation, type Program, type Ref, type Row } from "./program.ts";
import {
  blank, bytes, cells, fits, isList, isRecord, isScalar, isText, text, typeName, type RecordShape, type Type, type Value,
} from "./types.ts";

export { rank, sorting, type Collection, type Local, type Operation, type Program, type Ref, type Row } from "./program.ts";

interface Linked {
  ast: Unit; bindings: Map<string, Routine>; types: Map<string, RecordShape>;
  exports: Map<string, Routine | RecordShape>; visiting?: boolean; done?: boolean;
  closure?: Set<Unit>;
}
interface Body { value: Term; requires?: Term[]; ensures?: Term[] }
interface Routine { unit: Linked; decl: Pure | Entry; params: Type[]; calls: Set<PureRoutine>; height: number; active: boolean; body?: Body }
type PureRoutine = Routine & { decl: Pure };
type Binary = "add" | "sub" | "mul" | "div" | "mod" | "eq" | "lt" | "le";
type Term = { type: Type } & (
  | { kind: "operand"; operand: number; mutable?: boolean }
  | { kind: "param"; param: number }
  | { kind: "op"; op: Operation | "join"; input?: number; reverse?: boolean; args: Term[]; at: Place; name?: string }
  | { kind: "call"; callee: PureRoutine; args: Term[]; at: Place }
  | { kind: "text"; text: number }
  | { kind: "cell"; cell: number }
  | { kind: "input"; input: number }
  | { kind: "field"; of: Term; offset: number; name: string }
  | { kind: "element"; of: Term; index: Term; at: Place; name: string });
/** An argument of an expanded call: a value, a place, or text built where it is used. */
type Argument = number | Loc | { term: Term; at: Place; params: Argument[] };

const fold = (name: string) => name.toLowerCase();
const binary = new Map<string, { op: Binary; reverse?: boolean; compares?: boolean }>([
  ["+", { op: "add" }], ["-", { op: "sub" }], ["*", { op: "mul" }], ["/", { op: "div" }], ["mod", { op: "mod" }],
  ["=", { op: "eq", compares: true }], ["<", { op: "lt", compares: true }], ["<=", { op: "le", compares: true }],
  [">", { op: "lt", reverse: true, compares: true }], [">=", { op: "le", reverse: true, compares: true }],
]);
const builtins = new Set(["size", "load", "slice", "mod", "not", "and", "or"]);
const typeNames = new Set(["int", "bool", "bytes", "port"]);
/** How a value was written, without positions: slips.points. */
function label(x: Expression, rootOnly = false): string {
  // SET and SORT name a path before binding checks its depth. A long suffix must not recurse.
  let suffix = "";
  while (x.kind === "field" || x.kind === "index") {
    if (!rootOnly && x.kind === "field") suffix = "." + x.name + suffix;
    x = x.of;
  }
  return (x.kind === "name" ? x.name : "This value") + suffix;
}
const root = (x: Expression) => fold(label(x, true));

function check(ok: unknown, code: string, message: string, at?: Place): asserts ok {
  if (!ok) throw new LedgerError(code, message, at);
}
const isPure = (fn: Routine | RecordShape | undefined): fn is PureRoutine => !!fn && "decl" in fn && fn.decl.kind === "pure";

type Saved = Cost & { closure: Set<Unit> };
type Checked = Saved & { bodies: Body[]; constants: Value[]; texts: string[]; here: Place };
interface Cache extends ParseCache {
  checked: Map<Unit, Checked>;
  generated: Map<Unit, Saved & { program: Program }>;
  stats: ParseCache["stats"] & { checked: number; checkHits: number; generated: number; generateHits: number };
  graph: { name: string; uses: string[]; key: string }[];
}

/** One bounded, in-memory cache per fixed compiler and profile. Count parses by UNIT, pure-body
 * checks by defining UNIT, and lowerings (including entry-local checks) by ENTRY. */
export function createCompiler(profile = backrooms) {
  checkProfile(profile);
  const cache: Cache = {
    syntax: new Map(), checked: new Map(), generated: new Map(), graph: [],
    stats: { parsed: 0, parseHits: 0, checked: 0, checkHits: 0, generated: 0, generateHits: 0 },
  };
  return {
    compile(source: string, meter = new Meter(profile), library = "") {
      if (meter.profile !== profile) throw new TypeError("Compiler and meter profiles differ.");
      return build(source, meter, library, cache);
    },
    stats: () => ({ ...cache.stats }),
    graph: () => structuredClone(cache.graph),
  };
}

/** Return mutable data without sharing it with a later run. Only library locations (which can
 * reference syntax trees) and aggregate local types need a general deep copy. */
function copyProgram(program: Program, work: number): Program {
  const copy = <T extends object>(value: T) => ({ ...value });
  const { inputs, outputs, registers, constants, cells, refs, texts, locals, code } = program;
  return {
    ...program, work, inputs: inputs.map(copy), outputs: outputs.map(copy), registers: registers.map(copy),
    constants: constants.slice(), cells: cells.slice(), refs: refs.map(copy), texts: texts.map(t => t.slice()),
    locals: locals.some(local => !isScalar(local.type)) ? structuredClone(locals) : locals.map(copy),
    code: code.some(row => row.at) ? structuredClone(code)
      : code.map(row => row.stops ? { ...row, stops: row.stops.slice() } : { ...row }),
  };
}

/** `library` is a second text with units the sheet may USE. A unit on the sheet replaces one of the same name there. */
export function compile(source: string, meter = new Meter(), library = ""): Program {
  return build(source, meter, library);
}

function build(source: string, meter: Meter, library: string, cache?: Cache): Program {
  const { profile } = meter, { limits } = profile;
  if (cache) cache.graph = []; // A rejected edit has no usable dependency graph.
  const units = parse(source, meter, undefined, cache);
  let here: Place = units[0]; // Fallback position for a limit reached between located checks.
  const constants = new Map<Value, number>(); // Pooled for the whole sheet in order of first use.
  const texts = new Map<string, number>();
  try {
    const { entry, pures } = link();
    if (cache) {
      // Link order groups definitions by UNIT, dependencies first.
      for (let first = 0; first < pures.length;) {
        let end = first + 1;
        while (end < pures.length && pures[end].unit === pures[first].unit) end++;
        checkUnit(pures.slice(first, end), cache);
        first = end;
      }
    } else for (const fn of pures) checkPure(fn);
    for (const fn of pures) height(fn, 1);
    if (!cache) return lower(entry);
    const { ast, closure } = entry.unit;
    const saved = cache.generated.get(ast);
    let program: Program;
    if (saved && matches(saved, closure!)) {
      cache.stats.generateHits++;
      remember(cache.generated, ast, saved, limits.units);
      program = saved.program;
    } else {
      cache.stats.generated++;
      const { work, nodes } = meter;
      program = lower(entry);
      remember(cache.generated, ast, { program, closure: closure!, work: meter.work - work, nodes: meter.nodes - nodes }, limits.units);
    }
    cache.graph = [...closure!].map(unit => ({
      name: fold(unit.name), uses: unit.uses.map(use => fold(use.name)), key: cache.syntax.get(unit)!.key,
    }));
    return copyProgram(program, meter.work);
  } catch (error) {
    if (error instanceof LedgerError) error.settle(here);
    throw error;
  }

  // Parsed objects are interned by exact positioned text. The linker builds a flat set across
  // actual edges, so inlined callees are covered once, including in a diamond of imports.
  function matches(saved: Saved, closure: Set<Unit>) {
    return saved.closure.size === closure.size && [...closure].every(unit => saved.closure.has(unit)) && reuse(meter, saved);
  }

  // A name resolves only in its own unit or through an exact USE ... ONLY list.
  function link() {
    const shelve = (list: Unit[]) => {
      const table = new Map<string, Linked>();
      for (const ast of list) {
        check(!table.has(fold(ast.name)), "duplicate-unit", `Two units are named ${ast.name}.`, ast);
        table.set(fold(ast.name), { ast, bindings: new Map(), types: new Map(), exports: new Map() });
      }
      return table;
    };
    const table = shelve(units);
    const own = [...table.values()];
    // The unit with an ENTRY is the program. Without one, report on the last unit.
    const root = own.find(unit => unit.ast.routines.some(r => r.kind === "entry")) ?? own.at(-1)!;
    // A sheet that needs nothing from the library is not held up by a mistake in it.
    if (library.trim() && units.some(unit => unit.uses.some(use => !table.has(fold(use.name))))) {
      for (const [key, unit] of shelve(parse(library, meter, true, cache))) if (!table.has(key)) table.set(key, unit);
    }
    let records = 0;
    const pures: PureRoutine[] = [];
    let entry: Routine | undefined;

    function visit(unit: Linked, at: Place, depth: number) {
      meter.charge();
      if (unit.done) return;
      const { ast, bindings, types, exports } = unit;
      check(!unit.visiting, "import-cycle", `${ast.name} is imported in a circle.`, at);
      meter.node(depth);
      unit.visiting = true;
      if (cache) unit.closure = new Set([ast]);
      const seen = new Set<string>();
      for (const use of ast.uses) bindUse(unit, use, seen, depth);
      const free = (key: string) => !bindings.has(key) && !types.has(key);
      for (const decl of ast.records) {
        here = decl;
        meter.node(2);
        check(free(fold(decl.name)) && !typeNames.has(fold(decl.name)), "duplicate", `The name ${decl.name} is already taken.`, decl);
        check(++records <= limits.records, "records", `A sheet has at most ${limits.records} RECORD types.`, decl);
        types.set(fold(decl.name), shape(unit, decl));
      }
      for (const decl of ast.routines) {
        here = decl;
        meter.node(2);
        const key = fold(decl.name);
        check(free(key) && !builtins.has(key), "duplicate", `The routine name ${decl.name} is already taken.`, decl);
        const params = decl.kind === "pure" ? decl.params.map(item => resolve(unit, item.type, true)) : [];
        const fn: Routine = { unit, decl, params, calls: new Set(), height: 0, active: false };
        bindings.set(key, fn);
        if (isPure(fn)) {
          check(pures.length < limits.pures, "routines", `A sheet has at most ${limits.pures} pure routines.`, decl);
          pures.push(fn);
        } else {
          check(!decl.library, "entry", "A library holds RECORD types and PURE routines. Remove its ENTRY.", decl);
          check(unit === root, "entry", "A sheet runs one ENTRY. Another unit already has it.", decl);
          if (decl.kind === "entry") checkEffects(decl, meter);
          entry = fn;
        }
      }
      for (const name of ast.exports) {
        meter.charge();
        const key = fold(name);
        const fn = bindings.get(key);
        const made = ast.records.some(decl => fold(decl.name) === key) ? types.get(key) : fn?.unit === unit ? fn : undefined;
        check(made && !exports.has(key), "export", `EXPORT ${name} needs one routine or RECORD of that name in ${ast.name}.`, ast);
        exports.set(key, made);
      }
      unit.done = true;
    }
    function bindUse(unit: Linked, use: Use, seen: Set<string>, depth: number) {
      meter.charge();
      here = use;
      const key = fold(use.name);
      const dep = table.get(key);
      check(dep, "import", `No unit ${use.name} VERSION ${use.version} on this sheet${library.trim() ? " or in the installed library"
        : ". Paste it above, or install its library"}.`, use);
      check(dep.ast.version === use.version, "import", `${dep.ast.name} here is VERSION ${dep.ast.version}, not ${use.version}.`, use);
      check(!seen.has(key), "duplicate-import", `${use.name} already has a USE line.`, use);
      seen.add(key);
      visit(dep, use, depth + 1);
      if (unit.closure) for (const member of dep.closure!) unit.closure.add(member);
      for (const name of use.only) {
        meter.charge();
        const key = fold(name), found = dep.exports.get(key);
        check(found && ("fields" in found || isPure(found)), "import", `${use.name} does not export a RECORD or pure routine ${name}.`, use);
        check(!unit.bindings.has(key) && !unit.types.has(key), "duplicate", `The name ${name} is imported twice.`, use);
        if ("fields" in found) unit.types.set(key, found);
        else unit.bindings.set(key, found);
      }
    }

    visit(root, root.ast, 1);
    const stray = own.find(unit => !unit.done)?.ast;
    if (stray) {
      check(false, "stray-unit", `Nothing uses the unit ${stray.name}. Add a USE line or remove it.`, stray);
    }
    check(entry && root.exports.has(fold(entry.decl.name)), "entry", entry
      ? `Add EXPORT ${entry.decl.name} so the desk can run it.` : "The sheet needs an exported ENTRY ROUTINE.", root.ast);
    return { entry: entry as Routine & { decl: Entry }, pures };
  }

  function shape(unit: Linked, decl: RecordType): RecordShape {
    check(decl.fields.length <= limits.fields, "records", `A RECORD has at most ${limits.fields} fields.`, decl);
    const result: RecordShape = { kind: "record", name: decl.name, fields: [], cells: 0, bytes: 0 };
    const names = new Set<string>();
    for (const item of decl.fields) {
      names.add(declare(names, item));
      const type = resolve(unit, item.type);
      result.fields.push({ name: item.name, type, offset: result.cells });
      result.cells += cells(type);
      result.bytes += bytes(type);
      fitsMemory(result.bytes, item);
    }
    return result;
  }
  function fitsMemory(size: number, at: Place) {
    check(size <= limits.memory, "memory", `Lists, texts and records take ${size} bytes here. A sheet has ${limits.memory}.`, at);
  }
  /** `param` allows Bytes and lists of any length, as a PURE routine takes them. */
  function resolve(unit: Linked, name: TypeName, param = false): Type {
    const key = fold(name.name);
    let sizes = name.sizes;
    let type: Type;
    if (key === "int") type = "Int";
    else if (key === "bool") type = "Bool";
    else if (key === "bytes") {
      if (param && !sizes.length) return text;
      check(!param || sizes.length > 1, "type", "A PURE routine takes text of any length. Write Bytes without a size.", name);
      const [cap] = sizes;
      check(cap && cap <= limits.text, "type", `Say how many bytes it can hold, 1 to ${limits.text}, as in Bytes[16].`, name);
      type = { kind: "bytes", cap };
      sizes = sizes.slice(1);
    } else {
      const record = unit.types.get(key);
      check(record, "type", `There is no type ${name.name} above this line. Use Int, Bool, Bytes[n] or a RECORD.`, name);
      type = record;
    }
    if (!sizes.length) return type;
    check(sizes.length === 1, "type", "A list holds single values. Put an inner list in a RECORD.", name);
    const [length] = sizes;
    check(length === undefined ? param : length >= 1 && length <= limits.list, "type",
      `Say how many values it holds, 1 to ${limits.list}, as in ${typeName(type)}[8].`, name);
    if (length) fitsMemory(length * bytes(type), name);
    return { kind: "list", of: type, length };
  }

  function expected<T extends Type>(term: Term, type: T, at: Place) {
    check(fits(type, term.type), "type", `Expected ${typeName(type)} here, got ${typeName(term.type)}.${
      isText(type) && term.type === "Int" ? " Write (text n) to turn a number into text." : ""}`, at);
    return term;
  }

  // Bind in the environment of the definition. Parameters stay positions, never captured names.
  // `list` allows the bare name of an input, where a whole list is wanted.
  function bind(fn: Routine, locals: ReadonlyMap<string, Term>, inputs: ReadonlyMap<string, number> | undefined,
    x: Expression, depth = 1, list = false): Term {
    here = x;
    meter.node(depth);
    const child = (arg: Expression, list = false) => bind(fn, locals, inputs, arg, depth + 1, list);
    const whole = (arg: Expression, type: Type) => expected(child(arg, isList(type)), type, arg);
    const op = (op: Operation | "join", type: Type, args: Term[], more?: { input?: number; reverse?: boolean; name?: string }): Term =>
      ({ kind: "op", type, op, args, at: x, ...more });
    if (x.kind === "int" || x.kind === "bool") return { kind: "operand", type: x.kind === "int" ? "Int" : "Bool", operand: literal(x.value) };
    if (x.kind === "text") {
      check(x.value.length <= limits.text, "text-limit", `Text has at most ${limits.text} characters.`, x);
      return { kind: "text", type: text, text: stringLiteral(x.value) };
    }
    const input = (name: string) => {
      const input = inputs?.get(fold(name));
      check(input !== undefined, "port", inputs ? `${x.kind === "index" ? name : "That"} is not an input of this ENTRY or a list declared above.`
        : "A PURE routine cannot read inputs. Pass the value as an argument.", x);
      return input;
    };
    if (x.kind === "name") {
      const key = fold(x.name);
      const term = locals.get(key);
      if (!term && list && inputs?.has(key)) return { kind: "input", type: { kind: "list", of: "Int" }, input: inputs.get(key)! };
      check(term, "name", inputs?.has(key) ? `${x.name} is an input list. Use ${x.name}[0] or (size ${x.name}).`
        : `${x.name} is not declared above this line.`, x);
      return term;
    }
    if (x.kind === "index") {
      if (x.of.kind === "name" && !locals.has(fold(x.of.name))) {
        const port = input(x.of.name);
        return op("read", "Int", [whole(x.index, "Int")], { input: port });
      }
      const of = child(x.of, true);
      const name = label(x);
      check(isList(of.type) || isText(of.type), "type", `${name} is ${typeName(of.type)}. Only a list or Bytes takes a position in [ ].`, x);
      return { kind: "element", type: isList(of.type) ? of.type.of : "Int", of, index: whole(x.index, "Int"), at: x, name };
    }
    if (x.kind === "field") {
      const of = child(x.of);
      const { type } = of;
      const record = isList(type) ? type.of : type;
      check(isRecord(record), "type", `${label(x.of)} is ${typeName(type)} and has no field ${x.name}.`, x);
      const field = record.fields.find(field => fold(field.name) === fold(x.name));
      check(field, "field", `${record.name} has no field ${x.name}. It has ${record.fields.map(field => field.name).join(", ")}.`, x);
      check(!isList(type) || !isList(field.type), "type", `Pick one ${record.name} first, as in ${label(x.of)}[0].${field.name}.`, x);
      return {
        kind: "field", type: isList(type) ? { ...type, of: field.type, column: true } : field.type, of, offset: field.offset, name: label(x),
      };
    }
    const key = fold(x.name);
    if (key === "size") {
      const [arg] = x.args;
      check(x.args.length === 1, "port", "Write (size input) with one input name, list or text.", x);
      if (arg.kind === "name" && !locals.has(fold(arg.name))) return op("size", "Int", [], { input: input(arg.name) });
      const of = child(arg, true);
      check(isList(of.type) || isText(of.type), "port", `${label(arg)} is ${typeName(of.type)}. (size …) counts an input, a list or text.`, x);
      return op(isList(of.type) ? "size" : "length", "Int", [of]);
    }
    const arity = (n: number) => check(x.args.length === n, "arity", `${x.name} takes ${n} value${n === 1 ? "" : "s"}, got ${x.args.length}.`, x);
    // Eager forms would change which faults a program can reach, so v1 leaves them out.
    check(key !== "and" && key !== "or", "short-circuit", `${x.name} is not available in v1. Nest two IF blocks.`, x);
    if (key === "slice" && x.args.length === 3) {
      const of = child(x.args[0], true);
      check(isText(of.type) || isList(of.type) && of.type.of === "Int", "type",
        `(slice from start length) cuts text, an input or a list of Int, not ${typeName(of.type)}.`, x);
      return op(isText(of.type) ? "trim" : "take", text, [of, whole(x.args[1], "Int"), whole(x.args[2], "Int")], { name: label(x.args[0]) });
    }
    if (key === "load" || key === "not" || key === "slice") {
      check(key === "not" || inputs, "effect", "A PURE routine cannot use scratch.", x);
      arity(key === "slice" ? 2 : 1);
      const type = key === "not" ? "Bool" : "Int";
      return op(key === "slice" ? "copy" : key, key === "slice" ? text : type, x.args.map(arg => whole(arg, type)));
    }
    const math = binary.get(key);
    if (math) {
      arity(2);
      const args = x.args.map(arg => child(arg));
      const [{ type: first }] = args;
      if (math.op === "eq" && isText(first)) return op("same", "Bool", [args[0], expected(args[1], text, x.args[1])]);
      check(math.op !== "eq" || isScalar(first), "type", `Compare ${typeName(first)} one value at a time.`, x);
      const type = math.op === "eq" ? first : "Int";
      args.forEach((arg, i) => expected(arg, type, x.args[i]));
      return op(math.op, math.compares ? "Bool" : "Int", args, { reverse: math.reverse });
    }
    const callee = fn.unit.bindings.get(key);
    if (!callee) {
      // Collection operations came after v1. A routine on a sheet may still use such a name.
      if (isCollection(key)) return collection(key);
      if (key === "join") {
        check(x.args.length, "arity", "join takes at least one text.", x);
        return op("join", text, x.args.map(arg => whole(arg, text)));
      }
      if (key === "text" || key === "char") {
        arity(1);
        return op(key === "text" ? "digits" : "char", text, [whole(x.args[0], "Int")]);
      }
      check(!fn.unit.types.has(key), "call", `(${x.name} …) fills a whole ${x.name}. Use it alone, as in SET item = (${x.name} …).`, x);
    }
    check(isPure(callee), "call", `There is no operation or pure routine ${x.name}.`, x);
    arity(callee.decl.params.length);
    const args = x.args.map((arg, i) => whole(arg, callee.params[i]));
    fn.calls.add(callee);
    const { returns } = callee.decl;
    return { kind: "call", type: returns === "Bytes" ? text : returns, callee, args, at: x };

    function collection(key: Collection) {
      const { args } = x as Expression & { kind: "call" };
      const seeks = key === "count" || key === "find";
      const least = seeks ? 2 : 1;
      check(args.length === least || args.length === least + 1, "arity",
        `Write (${key} list${seeks ? " value" : ""}), or add how many values to use from the start.`, x);
      const of = child(args[0], true);
      const { type } = of;
      check(isList(type) && (type.of === "Int" || seeks && type.of === "Bool"), "type",
        `${key} needs a list of Int${seeks ? " or Bool" : ""}, got ${typeName(type)}.${
          isList(type) && isRecord(type.of) ? ` Name a field, as in ${label(args[0])}.${type.of.fields[0].name}.` : ""}`, args[0]);
      return op(key, "Int", [of, ...args.slice(1).map((arg, i) => whole(arg, seeks && !i ? type.of : "Int"))], { name: label(args[0]) });
    }
  }

  function literal(value: Value) {
    if (!constants.has(value)) constants.set(value, constants.size);
    return ~constants.get(value)!;
  }
  function stringLiteral(value: string) {
    if (!texts.has(value)) texts.set(value, texts.size);
    return texts.get(value)!;
  }

  function checkUnit(group: PureRoutine[], cache: Cache) {
    const { ast, closure } = group[0].unit;
    const saved = cache.checked.get(ast);
    if (saved && matches(saved, closure!)) {
      cache.stats.checkHits++;
      remember(cache.checked, ast, saved, unitCapacity(limits));
      here = saved.here;
      const { constants: values, texts: strings } = saved;
      // Pool slots and callees belong to this particular link. Rebind in source order without
      // resolving names, checking argument types or mutating the previous typed terms.
      group.forEach((fn, i) => {
        function restore(term: Term): Term {
          switch (term.kind) {
            case "operand": return { ...term, operand: literal(values[~term.operand]) };
            case "text": return { ...term, text: stringLiteral(strings[term.text]) };
            case "param": return { ...term, type: fn.params[term.param] ?? term.type }; // result follows the parameters.
            case "field": return { ...term, of: restore(term.of) };
            case "element": return { ...term, of: restore(term.of), index: restore(term.index) };
            case "op": return { ...term, args: term.args.map(restore) };
            case "call": {
              const args = term.args.map(restore);
              const callee = fn.unit.bindings.get(fold(term.callee.decl.name)) as PureRoutine;
              fn.calls.add(callee);
              return { ...term, callee, args };
            }
            case "cell": case "input": throw new Error("Unexpected ENTRY storage in a cached PURE routine.");
          }
        }
        const body = saved.bodies[i];
        fn.body = { requires: body.requires?.map(restore), value: restore(body.value), ensures: body.ensures?.map(restore) };
      });
      return;
    }
    cache.stats.checked++;
    const { work, nodes } = meter;
    for (const fn of group) checkPure(fn);
    remember(cache.checked, ast, {
      closure: closure!, bodies: group.map(fn => fn.body!), here, constants: [...constants.keys()], texts: [...texts.keys()],
      work: meter.work - work, nodes: meter.nodes - nodes,
    }, unitCapacity(limits));
  }

  // Check every definition, used or not, before expanding any call.
  function checkPure(fn: PureRoutine) {
    meter.charge();
    const { decl } = fn;
    check(decl.params.length <= limits.params, "signature", `A routine has at most ${limits.params} parameters.`, decl);
    const annotated = decl.requires || decl.ensures;
    if (annotated) check(decl.returns !== "Bytes" && fn.params.every(isScalar), "signature",
      "REQUIRES and ENSURES need Int or Bool parameters and result.", decl);
    const locals = new Map<string, Term>();
    for (const [param, item] of decl.params.entries()) {
      declare(locals, item);
      if (annotated) check(fold(item.name) !== "result", "duplicate", "In a contract, result names the return value in ENSURES.", item);
      locals.set(fold(item.name), { kind: "param", type: fn.params[param], param });
    }
    const predicate = (x: Expression) => expected(bind(fn, locals, undefined, x), "Bool", x);
    const requires = decl.requires?.map(predicate);
    const value = expected(bind(fn, locals, undefined, decl.value), decl.returns === "Bytes" ? text : decl.returns, decl.value);
    if (decl.ensures) locals.set("result", { kind: "param", type: value.type, param: fn.params.length });
    fn.body = { requires, value, ensures: decl.ensures?.map(predicate) };
  }
  function height(fn: PureRoutine, depth: number): number {
    meter.charge();
    here = fn.decl;
    check(!fn.active, "recursion", `${fn.decl.name} calls itself. Use REPEAT in the ENTRY.`, fn.decl);
    check(depth <= limits.depth, "depth", `Routines call each other deeper than ${limits.depth} levels.`, fn.decl);
    if (fn.height) return fn.height;
    fn.active = true;
    let n = 1;
    for (const callee of fn.calls) n = Math.max(n, 1 + height(callee, depth + 1));
    fn.active = false;
    meter.node(n);
    return fn.height = n;
  }
  function declare(names: { has(key: string): boolean }, item: Place & { name: string }) {
    meter.charge();
    check(!names.has(fold(item.name)), "duplicate", `${item.name} is already declared.`, item);
    return fold(item.name);
  }

  function lower(entry: Routine & { decl: Entry }): Program {
    const main = entry.decl;
    here = main;
    check(main.scratch <= limits.scratch, "interface", `SCRATCH holds at most ${limits.scratch} bytes.`, main);
    check(main.params.length <= limits.params && main.yields.length <= limits.yields, "interface",
      `An ENTRY has at most ${limits.params} inputs and ${limits.yields} outputs.`, main);
    const inputs = new Map<string, number>();
    for (const item of main.params) inputs.set(declare(inputs, item), inputs.size);
    const outputs = new Map<string, number>();
    for (const item of main.yields) outputs.set(declare(outputs, item), outputs.size);

    const code: Row[] = [];
    let labels = 0; // Count toward the row limit, as in the symbolic form.
    const registers: Program["registers"] = [];
    const locals: Local[] = [];
    const declared = new Map<string, Local>();
    const refs: Ref[] = [];
    const image: Value[] = [];
    let memory = 0;
    /** Lines of statements waiting for their first row, and the place on the sheet that called the library. */
    let stops: number[] = [];
    let site: Place = main;
    const temporaries: Record<Scalar, { slots: number[]; used: number }> = { Int: { slots: [], used: 0 }, Bool: { slots: [], used: 0 } };

    // Every local in the entry has its own slot and name, but is visible only in its block.
    function reserve(body: Statement[]) {
      for (const s of body) {
        meter.charge();
        here = s;
        if (s.kind === "var") for (const item of s.items) local(item, resolve(entry.unit, item.type));
        else if (s.kind === "let") local(s, "Bool"); // The type is inferred when it is lowered.
        else if (s.kind === "repeat") reserve(s.body);
        else if (s.kind === "if") {
          reserve(s.then);
          reserve(s.else);
        }
      }
    }
    function local(item: Place & { name: string }, type: Type) {
      check(registers.length < limits.registers && locals.length < limits.registers, "registers", `More than ${limits.registers} local names.`, item);
      check(!inputs.has(fold(item.name)), "duplicate", `${item.name} is already an input.`, item);
      const result: Local = { name: item.name, type, from: Infinity, to: Infinity };
      declared.set(declare(declared, item), result);
      locals.push(result);
      if (isScalar(type)) {
        result.slot = registers.length;
        registers.push({ name: item.name, type });
        return;
      }
      memory += bytes(type);
      fitsMemory(memory, item);
      result.cell = image.length;
      blank(type, image);
    }
    reserve(main.body);

    function room(at: Place) {
      meter.charge();
      here = at;
      check(code.length + labels < limits.rows, "code-limit", `The sheet compiles to more than ${limits.rows} rows.`, at);
    }
    function emit(at: Place, op: Operation, a = 0, b = 0, c = 0, name?: string) {
      room(at);
      const row: Row = { op, a, b, c, line: at.library ? site.line : at.line };
      if (at.library) row.at = at;
      if (name) row.name = name;
      if (stops.length) row.stops = stops;
      stops = [];
      code.push(row);
      return row;
    }
    function ref(name: string, loc: Loc, count = 0) {
      refs.push({ name, ...loc, count });
      return refs.length - 1;
    }
    /** Rows that jump to a label. Placing it points them at the next row. */
    interface Label { rows: Row[] }
    function place(at: Place, label: Label) {
      room(at);
      labels++;
      for (const row of label.rows) row[row.op === "br" ? "b" : "a"] = code.length;
    }
    // Temporaries never outlive their statement, so each statement starts over with the same slots.
    function temporary(type: Scalar, at: Place) {
      const pool = temporaries[type];
      if (pool.used === pool.slots.length) {
        check(registers.length < limits.registers, "registers", `This formula needs more than ${limits.registers} local slots. Split it with LET.`, at);
        pool.slots.push(registers.length);
        registers.push({ type });
      }
      return pool.slots[pool.used++];
    }

    const spot = (term: Term, at: Place) => "at" in term ? term.at : at;
    /** Expand a pure routine in place. */
    function inside<T>(callee: PureRoutine, at: Place, work: (at: Place) => T): T {
      const { value } = callee.decl;
      const before = site;
      if (!at.library) site = at;
      const result = work(value);
      site = before;
      return result;
    }
    function pass(term: Term, at: Place, params: Argument[], depth: number): Argument {
      if (isScalar(term.type)) return value(term, at, undefined, params, depth);
      return isText(term.type) ? stored(term, at, params, depth) ?? { term, at, params } : locate(term, at, params, depth);
    }

    // Evaluate each argument once, left to right, even for a swapped comparison or an unused one.
    function value(term: Term, at: Place, dest?: number, params: Argument[] = [], depth = 1): number {
      here = at;
      meter.node(depth);
      const child = (arg: Term) => value(arg, spot(arg, at), undefined, params, depth + 1);
      /** The destination is claimed after the arguments, so slots are shared as before. */
      const put = (op: Operation, b = 0, c = 0, name?: string) => {
        dest ??= temporary(term.type as Scalar, at);
        emit(at, op, dest, b, c, name);
        return dest;
      };
      switch (term.kind) {
        case "operand": case "param": {
          const operand = term.kind === "operand" ? term.operand : params[term.param] as number;
          return dest === undefined ? operand : put("set", operand);
        }
        case "call": {
          const { callee } = term, body = callee.body!;
          const args = term.args.map(arg => pass(arg, spot(arg, at), params, depth + 1));
          const verify = (op: "requires" | "ensures") => body[op]?.forEach((test, i) => {
            const place = callee.decl[op]![i];
            if (!place.library) stops.push(place.line);
            const operand = value(test, place, undefined, args, depth + 1);
            const { line, column, library } = place;
            emit(place, op, operand, 0, 0, callee.decl.name).at = { line, column, library };
          });
          return inside(callee, at, pos => {
            verify("requires");
            if (!pos.library) stops.push(pos.line);
            // SET x = (f x) must keep the original x available until every postcondition passes.
            const result = value(body.value, pos, body.ensures ? undefined : dest, args, depth + 1);
            if (!body.ensures) return result;
            args.push(result);
            verify("ensures");
            return dest === undefined ? result : put("set", result);
          });
        }
        case "element": {
          const { of, index, name } = term;
          if (isText(of.type)) {
            const loc = stored(of, at, params, depth + 1);
            if (!loc) buildText(of, at, params, depth + 1);
            const n = child(index);
            return loc ? put("pick", n, ref(name, loc), name) : put("index", n);
          }
          const list = locate(of, at, params, depth + 1);
          if (list.input !== undefined) return put("read", list.input, child(index));
          const { base, offset } = element(list, term, at, params, depth);
          return put("get", base, offset, name);
        }
        case "field": {
          const { base, offset } = locate(term, at, params, depth);
          return put("get", base, offset, term.name);
        }
        case "op": break;
        default: throw new Error("Not a single value: " + term.kind);
      }
      const { op, args } = term;
      if (isCollection(op)) {
        const list = locate(args[0], at, params, depth + 1);
        const seeks = op === "count" || op === "find";
        const wanted = seeks ? child(args[1]) : 0;
        const first = args[seeks ? 2 : 1];
        return put(op, ref(term.name!, list, first ? child(first) : length(list, at)), wanted, term.name);
      }
      if (op === "size" && args.length) {
        const list = locate(args[0], at, params, depth + 1);
        if (list.input !== undefined) return put("size", list.input);
        return dest === undefined ? literal(list.length) : put("set", literal(list.length));
      }
      if (op === "length") {
        const loc = stored(args[0], at, params, depth + 1);
        if (loc) return put("get", loc.base, loc.offset, "size");
        buildText(args[0], at, params, depth + 1);
        return put("length");
      }
      if (op === "same") {
        for (const arg of args) buildText(arg, spot(arg, at), params, depth + 1);
        return put("same");
      }
      const operands = args.map(child);
      if (term.reverse) operands.reverse();
      if (term.input !== undefined) operands.unshift(term.input);
      return put(op as Operation, ...operands);
    }
    function length(list: Loc, at: Place) {
      if (list.input === undefined) return literal(list.length);
      const dest = temporary("Int", at);
      emit(at, "size", dest, list.input);
      return dest;
    }

    /** The place of a list, a record, stored text or one of their parts. */
    function locate(term: Term, at: Place, params: Argument[] = [], depth = 1): Loc {
      here = at;
      meter.node(depth);
      const part = (type: Type) => isList(type) ? { stride: cells(type.of), length: type.length! } : { stride: 0, length: 0 };
      switch (term.kind) {
        case "cell": return { base: literal(0), offset: term.cell, ...part(term.type) };
        case "input": return { input: term.input, base: 0, offset: 0, stride: 1, length: 0 };
        case "param": return params[term.param] as Loc;
        case "field": {
          const of = locate(term.of, at, params, depth + 1);
          return { ...of, offset: of.offset + term.offset, ...(!isList(term.of.type) && part(term.type)) };
        }
        case "element": return element(locate(term.of, at, params, depth + 1), term, at, params, depth);
        default: throw new Error("Not a place: " + term.kind);
      }
    }
    function element(list: Loc, term: Term & { kind: "element" }, at: Place, params: Argument[], depth: number): Loc {
      const index = value(term.index, spot(term.index, at), undefined, params, depth + 1);
      if (index >= 0) {
        const base = temporary("Int", at);
        emit(at, "seek", base, index, ref(term.name, list), term.name);
        return { base, offset: list.offset, stride: 0, length: 0 };
      }
      const known = [...constants.keys()][~index] as number;
      check(known >= 0 && known < list.length, "bounds", `${term.name}[${known}] does not exist. Positions run from 0 to ${list.length - 1}.`, at);
      return { base: list.base, offset: list.offset + known * list.stride, stride: 0, length: 0 };
    }
    /** Text that already has a place needs no copy to be measured or indexed. */
    function stored(term: Term, at: Place, params: Argument[], depth: number): Loc | undefined {
      if (term.kind === "param") {
        const param = params[term.param] as Exclude<Argument, number>;
        return "term" in param ? undefined : param;
      }
      return term.kind === "cell" || term.kind === "field" || term.kind === "element" ? locate(term, at, params, depth) : undefined;
    }
    function buildText(term: Term, at: Place, params: Argument[] = [], depth = 1) {
      emit(at, "open");
      append(term, at, params, depth);
    }
    /** Add to the text being built. */
    function append(term: Term, at: Place, params: Argument[], depth: number) {
      here = at;
      meter.node(depth);
      const child = (arg: Term) => value(arg, spot(arg, at), undefined, params, depth + 1);
      if (term.kind === "text") emit(at, "lit", term.text);
      else if (term.kind === "call") {
        const args = term.args.map(arg => pass(arg, spot(arg, at), params, depth + 1));
        inside(term.callee, at, body => {
          if (!body.library) stops.push(body.line);
          append(term.callee.body!.value, body, args, depth + 1);
        });
      } else if (term.kind !== "op") {
        const param = term.kind === "param" ? params[term.param] as Exclude<Argument, number> : undefined;
        if (param && "term" in param) append(param.term, param.at, param.params, depth + 1);
        else {
          const { base, offset } = locate(term, at, params, depth);
          emit(at, "span", base, offset);
        }
      } else if (term.op === "join") for (const arg of term.args) append(arg, spot(arg, at), params, depth + 1);
      else if (term.op === "trim") {
        const [from, start, count] = term.args;
        buildText(from, spot(from, at), params, depth + 1);
        const first = child(start);
        emit(at, "trim", first, child(count));
      } else if (term.op === "take") {
        const [from, start, count] = term.args;
        const list = locate(from, at, params, depth + 1);
        const first = child(start), n = child(count);
        emit(at, "take", ref(term.name!, list, length(list, at)), first, n, term.name);
      } else emit(at, term.op === "copy" ? "cut" : term.op, ...term.args.map(child));
    }

    /** SET on a list, text, record or part of one. */
    function assign(s: Statement & { kind: "set" }, bound: (x: Expression, list?: boolean) => Term) {
      const to = bound(s.to);
      const { type } = to;
      const name = label(s.to);
      const single = (type: Type) => value(expected(bound(s.value), type, s.value), s.value);
      if (to.kind === "element" && isText(to.of.type)) {
        const loc = locate(to.of, s);
        const index = value(to.index, s);
        emit(s, "poke", ref(name, loc), index, single("Int"), name);
        return;
      }
      check(to.kind === "cell" || to.kind === "field" || to.kind === "element", "assignment", `${name} cannot change.`, s);
      check(!isList(type) || !type.column, "type", `${name} is a field of every record. Pick one record with [ ].`, s);
      const loc = locate(to, s);
      const { base, offset } = loc;
      if (isScalar(type)) emit(s, "put", base, single(type), offset, name);
      else if (isText(type)) {
        const from = expected(bound(s.value), type, s.value);
        check(s.value.kind !== "text" || s.value.value.length <= type.cap!, "capacity", `${name} holds ${type.cap} bytes. This text is longer.`, s.value);
        buildText(from, spot(from, s));
        emit(s, "keep", base, offset, type.cap!, name);
      } else if (isRecord(type) && s.value.kind === "call" && entry.unit.types.get(fold(s.value.name)) === type) {
        const { args } = s.value, { fields } = type;
        check(args.length === fields.length, "arity", `${type.name} takes ${fields.length} values, got ${args.length}. Its fields are ${fields.map(f => f.name).join(", ")}.`, s.value);
        // Every value is ready before the first field changes, so a record can be built from itself.
        const values = fields.map((field, i) => {
          check(isScalar(field.type) || isText(field.type), "type", `(${type.name} …) fills Int, Bool and Bytes fields. ${field.name} is ${
            typeName(field.type)}, so SET each field on its own line.`, args[i]);
          const from = expected(bound(args[i]), field.type, args[i]);
          if (isScalar(field.type)) return value(from, args[i]);
          buildText(from, args[i]);
          return 0;
        });
        for (let i = fields.length - 1; i >= 0; i--) {
          const { type, offset: inner, name: field } = fields[i];
          if (isText(type)) emit(s, "keep", base, offset + inner, type.cap!, `${name}.${field}`);
          else emit(s, "put", base, values[i], offset + inner, `${name}.${field}`);
        }
      } else {
        const from = expected(bound(s.value, isList(type)), type, s.value);
        check(!isList(from.type) || !from.type.column, "type", `Copy ${label(s.value)} one value at a time.`, s.value);
        emit(s, "move", ref(name, loc), ref(label(s.value), locate(from, s.value)), cells(type), name);
      }
    }

    function block(body: Statement[], outer: ReadonlyMap<string, Term>, loops: number): boolean {
      meter.charge(outer.size + 1);
      const locals = new Map(outer);
      const scope: Local[] = [];
      const marks = new Map<string, Label & { index: number; declarations: number }>();
      let declarations = 0;
      for (const [index, s] of body.entries()) {
        meter.charge();
        if (s.kind === "var" || s.kind === "let") declarations++;
        if (s.kind === "mark") marks.set(declare(marks, s), { index, declarations, rows: [] });
      }
      const term = (x: Expression, list = false) => bind(entry, locals, inputs, x, 1, list);
      /** The name can be read from the next row to the end of this block. */
      const show = (local: Local) => {
        local.from = code.length;
        scope.push(local);
      };
      const operand = (x: Expression, type: Scalar) => value(expected(term(x), type, x), x);
      declarations = 0;
      let ends = false;
      for (const [index, s] of body.entries()) {
        meter.charge();
        here = s;
        temporaries.Int.used = temporaries.Bool.used = 0;
        stops = [s.line];
        site = s;
        ends = false;
        switch (s.kind) {
          case "var":
            declarations++;
            for (const item of s.items) {
              meter.charge();
              const key = fold(item.name);
              const local = declared.get(key)!;
              const { type, slot, cell = 0 } = local;
              locals.set(key, slot === undefined ? { kind: "cell", type, cell } : { kind: "operand", type, operand: slot, mutable: true });
              if (loops) {
                if (slot === undefined) emit(s, "wipe", cell, cells(type), 0, item.name);
                else emit(s, "set", slot, literal(type === "Int" ? 0 : false));
              }
              show(local);
            }
            break;
          case "let": {
            declarations++;
            const from = term(s.value);
            check(isScalar(from.type), "type", `LET keeps an Int or Bool. Declare VAR ${s.name}: ${
              isText(from.type) ? "Bytes[n]" : typeName(from.type)}, then use SET.`, s);
            const local = declared.get(fold(s.name))!;
            const dest = local.slot!;
            registers[dest].type = local.type = from.type;
            value(from, s, dest);
            locals.set(fold(s.name), { kind: "operand", type: from.type, operand: dest });
            show(local);
            break;
          }
          case "set": {
            if (s.to.kind === "name") {
              const to = locals.get(fold(s.to.name));
              check(to && (to.kind === "cell" || to.kind === "operand" && to.mutable), "assignment",
                to ? `${s.to.name} is a LET and cannot change. Declare it with VAR.` : `Declare VAR ${s.to.name}: Int or Bool above this line.`, s);
              if (to.kind === "operand") {
                value(expected(term(s.value), to.type, s.value), s, to.operand);
                break;
              }
            }
            check(!inputs.has(root(s.to)), "assignment", `${label(s.to)} is an input and cannot change. Copy it to a list first.`, s);
            assign(s, term);
            break;
          }
          case "sort": {
            check(!inputs.has(root(s.list)), "assignment", `${label(s.list)} is an input and cannot change. Copy it to a list first.`, s);
            const list = term(s.list);
            const { type } = list;
            const name = label(s.list);
            check(isList(type) && !type.column, "type", isList(type) ? "Name the whole list, then BY and the field." : `${name} is not a list.`, s.list);
            let key = 0;
            if (isRecord(type.of)) {
              const { fields } = type.of;
              const field = fields.find(field => fold(field.name) === fold(s.by ?? ""));
              check(field?.type === "Int", "field", `SORT ${name} needs BY and one Int field of ${type.of.name}: ${
                fields.filter(field => field.type === "Int").map(field => field.name).join(", ") || "it has none"}.`, s);
              key = field.offset;
            } else check(type.of === "Int" && !s.by, "type", "SORT orders a list of Int, or records BY one of their Int fields.", s);
            const loc = locate(list, s);
            const count = s.count ? operand(s.count, "Int") : literal(loc.length);
            emit(s, "sort", ref(name, loc, count), key, Number(s.down), name);
            break;
          }
          case "store": {
            const offset = operand(s.offset, "Int");
            emit(s, "store", offset, operand(s.value, "Int"));
            break;
          }
          case "emit": {
            const output = outputs.get(fold(s.name));
            check(output !== undefined, "output", `Add ${s.name} to YIELDS before emitting it.`, s);
            const from = term(s.value);
            expected(from, main.yields[output].type === "Bytes" ? text : "Int", s.value);
            if (isText(from.type) && !(from.kind === "op" && from.op === "copy")) {
              buildText(from, spot(from, s));
              emit(s, "say", output);
            } else if (from.kind === "op" && from.op === "copy") {
              const [start, length] = from.args.map(arg => value(arg, spot(arg, s)));
              emit(s, "copy", output, start, length);
            } else emit(s, "emit", output, value(from, spot(from, s)));
            break;
          }
          case "return":
            emit(s, "halt");
            ends = true;
            break;
          case "repeat": {
            check(loops < limits.loops, "repeat", `REPEAT blocks nest at most ${limits.loops} deep.`, s);
            check(s.limit <= limits.repeat, "repeat", `LIMIT is at most ${limits.repeat}.`, s);
            const row = emit(s, "repeat", operand(s.count, "Int"), s.limit);
            const first = code.length;
            block(s.body, locals, loops + 1);
            emit(s, "next", first);
            row.c = code.length;
            break;
          }
          case "if": {
            const yes: Label = { rows: [] }, end: Label = { rows: [] };
            yes.rows.push(emit(s, "br", operand(s.test, "Bool")));
            const elseEnds = block(s.else, locals, loops);
            if (!elseEnds) end.rows.push(emit(s, "jmp"));
            place(s, yes);
            const thenEnds = block(s.then, locals, loops);
            if (!elseEnds) place(s, end);
            ends = elseEnds && thenEnds;
            break;
          }
          case "mark":
            place(s, marks.get(fold(s.name))!);
            break;
          case "goto": case "when": {
            const mark = marks.get(fold(s.name));
            check(mark, "target", `There is no MARK ${s.name} in this block.`, s);
            check(mark.index > index, "target", `MARK ${s.name} must come later. Use REPEAT to go back.`, s);
            check(mark.declarations === declarations, "target", `This jump skips a VAR or LET above MARK ${s.name}. Move the declaration up.`, s);
            if (s.kind !== "when") {
              mark.rows.push(emit(s, "jmp"));
              break;
            }
            const from = expected(term(s.test), "Bool", s.test);
            let dest: number | undefined;
            if (from.kind === "op" && (from.op === "eq" || from.op === "lt" || from.op === "le")) {
              const test = locals.get("test");
              check(test?.kind === "operand" && test.mutable && test.type === "Bool", "test", "Declare VAR test: Bool to compare in WHEN.", s);
              dest = test.operand;
            }
            mark.rows.push(emit(s, "br", value(from, s, dest)));
            break;
          }
        }
        stops = [];
      }
      for (const local of scope) local.to = code.length;
      return ends;
    }
    check(block(main.body, new Map(), 0), "return", "Every path through the ENTRY must end with RETURN.", main.body.at(-1));
    return {
      entry: main.name,
      inputs: main.params.map(p => ({ name: fold(p.name), byte: p.type === "Port<Byte>", line: p.line })),
      outputs: main.yields.map(y => ({ name: y.name, type: y.type })),
      registers, constants: [...constants.keys()], scratch: main.scratch, locals, refs,
      texts: [...texts.keys()].map(value => Array.from(value, letter => letter.charCodeAt(0))),
      cells: image, memory, code, worst: rank(code, refs, undefined, profile), work: meter.work,
      ...(profile !== backrooms && { profile }),
    };
  }
}
