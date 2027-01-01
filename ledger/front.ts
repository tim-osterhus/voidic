/**
 * Parses Ledger Blocks source into syntax trees. A sheet may hold several complete units.
 * The parser records source locations for declarations, expressions and statements.
 */
import { remember, reuse, unitCapacity, type Cost } from "./cache.ts";
import { services } from "./effects.ts";
import { LedgerError, type Meter, type Place, type Profile } from "./meter.ts";
import type { BufferKind } from "./storage.ts";

export type Scalar = "Int" | "Bool" | "Fixed";
export type PortType = "Port<Int>" | "Port<Byte>";
export type YieldType = "Int" | "Bytes";
/** A type as written: Int, Slip, Int[8], Bytes[12], Bytes[12][4], or Int[] in a PURE routine. */
export interface TypeName extends Place { name: string; sizes: (number | undefined)[] }
export interface Item<T = TypeName> extends Place { name: string; type: T }

export type Expression = Place & (
  | { kind: "int"; value: number }
  | { kind: "bool"; value: boolean }
  | { kind: "text"; value: string }
  | { kind: "name"; name: string }
  | { kind: "index"; of: Expression; index: Expression }
  | { kind: "field"; of: Expression; name: string }
  | { kind: "call"; name: string; args: Expression[] });

export type Statement = Place & (
  | { kind: "var"; items: Item[] }
  | { kind: "buffer"; name: string; type: BufferKind }
  | { kind: "push" | "remove"; name: string; value: Expression }
  | { kind: "insert"; name: string; key: Expression; value: Expression }
  | { kind: "pop" | "release" | "receive"; name: string }
  | { kind: "let" | "emit"; name: string; value: Expression }
  | { kind: "set"; to: Expression; value: Expression }
  | { kind: "sort"; list: Expression; by?: string; down: boolean; count?: Expression }
  | { kind: "store"; offset: Expression; value: Expression }
  | { kind: "return"; value?: Expression }
  | { kind: "mark" | "goto"; name: string }
  | { kind: "when"; test: Expression; name: string }
  | { kind: "repeat"; count: Expression; limit: number; body: Statement[] }
  | { kind: "while"; test: Expression; body: Statement[] }
  | { kind: "if"; test: Expression; then: Statement[]; else: Statement[] });

export type Pure = Place & {
  kind: "pure"; name: string; params: Item[]; returns: Scalar | "Bytes";
  requires?: Expression[]; ensures?: Expression[];
} & ({ value: Expression; body?: never } | { body: Statement[]; value?: never });
export interface Entry extends Place {
  kind: "entry"; name: string; params: Item<PortType>[]; yields: Item<YieldType>[]; scratch: number; body: Statement[];
  services?: string[];
  print?: true;
}
export interface Use extends Place { name: string; version: number; only: string[] }
export interface RecordType extends Place { name: string; fields: Item[] }
export interface Unit extends Place {
  name: string; version: number; uses: Use[]; exports: string[]; records: RecordType[]; routines: (Pure | Entry)[];
}

interface Token extends Place { text: string; key: string; word: boolean; digits?: string }

const operators = new Set(["+", "-", "*", "/", "=", "<", "<=", ">", ">="]);
const legacyResults = ["Int", "Bool", "Bytes"] as const;
const newline = "\n";

export interface ParseCache {
  syntax: Map<Unit, Cost & { profile: Profile; raw: string; key: string; line: number; column: number }>;
  stats: { parsed: number; parseHits: number };
}

export function parse(source: string, meter: Meter, library?: true, cache?: ParseCache): Unit[] {
  const { profile } = meter, { limits } = profile;
  // Significant digits are captured during the scan, so a long run of zeros is never converted.
  const lexeme = /[ \t]+|\r\n?|\n|![^\r\n]*|[A-Za-z][A-Za-z0-9_]{0,31}|[+-]?0*([0-9]+)|"[ !#-~]*"|->|<=|>=|\.(?=[A-Za-z])|[()[\],:<>+*/=-]/y;
  let pos = 0, line = 1, column = 1, parens = 0, indent = 0, uses = 0;
  let pureBody = false, extended = false;
  let token: Token = { line, column, library, text: "", key: "", word: false };

  function fail(code: string, message: string, at: Place = token): never {
    throw new LedgerError(code, message, at);
  }
  function found() {
    if (!token.key) return "the end of the sheet";
    if (token.key === newline) return "the end of the line";
    return token.text.length > 24 ? token.text.slice(0, 24) + "…" : token.text;
  }
  const wanted = (what: string) => `Expected ${what}, found ${found()}.`;
  function node(depth: number): Place {
    meter.node(depth);
    return library ? { line: token.line, column: token.column, library } : { line: token.line, column: token.column };
  }

  function advance() {
    while (pos < source.length) {
      token = { line, column, library, text: "", key: "", word: false };
      meter.charge();
      lexeme.lastIndex = pos;
      const match = lexeme.exec(source);
      if (!match) {
        fail("CHAR", source[pos] === '"' ? 'Text needs a closing " on the same line, and only plain keyboard characters between.'
          : "This character is not part of Ledger. Comments start with !");
      }
      const [text, digits] = match;
      const start = pos;
      pos += text.length;
      column += text.length;
      if (text[0] === " " || text[0] === "\t") continue;
      if (text[0] === "!") {
        meter.node(2);
        continue;
      }
      if (text[0] === "\r" || text[0] === "\n") {
        line++;
        column = 1;
        if (parens) continue; // A line may wrap inside parentheses.
        token.text = token.key = newline;
        return;
      }
      const word = /^[A-Za-z]/.test(text);
      token = { ...token, text, word, digits, key: word ? text.toUpperCase() : text };
      if ((word || digits) && start && /[A-Za-z0-9_]/.test(source[start - 1])) fail("TOKEN", "Put a space between these values.");
      if (word && text.length > 31) fail("NAME", "A name has at most 31 characters.");
      return;
    }
    token = { line, column, library, text: "", key: "", word: false };
  }

  const at = (key: string) => token.key === key;
  function take() {
    const { text } = token;
    if (at("(")) parens++;
    if (at(")")) parens--;
    advance();
    return text;
  }
  function expect(key: string) {
    if (!at(key)) fail("SYNTAX", wanted(key));
    take();
  }
  function skipLines() {
    while (at(newline)) advance();
  }
  function endLine() {
    if (!at(newline) && !at("")) fail("LINE", wanted("the end of the line"));
    skipLines();
  }
  function name() {
    if (!token.word || at("TRUE") || at("FALSE")) fail("NAME", wanted("a name"));
    return take();
  }
  function integer(mode: "signed" | "unsigned" | "positive" = "signed") {
    const unsigned = mode !== "signed";
    if (!token.digits || (unsigned && !/^[0-9]/.test(token.text))) {
      fail("INTEGER", wanted(unsigned ? "a whole number without a sign" : "a whole number"));
    }
    const magnitude = token.digits.length > 10 ? Infinity : Number(token.digits);
    const value = magnitude && token.text[0] === "-" ? -magnitude : magnitude;
    if (value < -2147483648 || value > 2147483647) fail("INTEGER", "Numbers run from -2147483648 to 2147483647.");
    if (mode === "positive" && !value) fail("LIMIT", "LIMIT must be at least 1.");
    take();
    return value;
  }
  function list<T>(item: () => T, items: T[] = []) {
    items.push(item());
    while (at(",")) {
      take();
      items.push(item());
    }
    return items;
  }
  function oneOf<T extends string>(allowed: readonly T[]): T {
    const spelling = allowed.find(type => at(type.toUpperCase())) ?? fail("TYPE", wanted(allowed.join(" or ")));
    take();
    return spelling;
  }
  function portType(): PortType {
    oneOf(["Port"]);
    expect("<");
    const element = oneOf(["Int", "Byte"]);
    expect(">");
    return `Port<${element}>`;
  }
  function declarations<T>(type: () => T, depth = 3, items?: Item<T>[]) {
    return list(() => {
      const start = node(depth);
      const id = name();
      expect(":");
      return { ...start, name: id, type: type() };
    }, items);
  }
  function typeName(): TypeName {
    if (!token.word) fail("TYPE", wanted("Int, Bool, Bytes[n] or the name of a RECORD"));
    const start: Place = { line: token.line, column: token.column, library };
    const id = take();
    const sizes: (number | undefined)[] = [];
    while (at("[")) {
      take();
      sizes.push(at("]") ? undefined : integer("unsigned"));
      expect("]");
    }
    return { ...start, name: id, sizes };
  }

  function expression(depth = indent + 3): Expression {
    const start = node(depth);
    if (token.digits) return { ...start, kind: "int", value: integer() };
    if (at("TRUE") || at("FALSE")) return { ...start, kind: "bool", value: take().toUpperCase() === "TRUE" };
    if (at("(")) {
      take();
      const op = operators.has(token.text) ? take() : name();
      const args: Expression[] = [];
      while (!at(")")) {
        if (at("")) fail("SYNTAX", "This ( is never closed.", start);
        args.push(expression(depth + 1));
      }
      take();
      return { ...start, kind: "call", name: op, args };
    }
    if (token.text[0] === '"') return { ...start, kind: "text", value: take().slice(1, -1) };
    return path(start, depth);
  }
  /** A name with any [position] and .field after it. */
  function path(start: Place, depth: number): Expression {
    let whole: Expression = { ...start, kind: "name", name: name() };
    for (;;) {
      if (at("[")) {
        take();
        const index = expression(depth + 1);
        expect("]");
        whole = { ...start, kind: "index", of: whole, index };
      } else if (at(".")) {
        meter.node(depth);
        take();
        whole = { ...start, kind: "field", of: whole, name: name() };
      } else return whole;
    }
  }

  function close(kind: string, start: Place) {
    expect("END");
    if (!at(kind)) fail("BLOCK", `${wanted("END " + kind)} It closes line ${start.line}.`);
    take();
  }
  function body() {
    const statements: Statement[] = [];
    while (!at("END") && !at("ELSE") && !at("")) {
      statements.push(statement());
      endLine();
    }
    return statements;
  }
  function nested() {
    indent++;
    endLine();
    const statements = body();
    indent--;
    return statements;
  }
  function statement(): Statement {
    const start = node(indent + 2);
    const kind = token.word ? token.key : "";
    switch (kind) {
      case "WHILE": case "BUFFER": case "PUSH": case "POP": case "INSERT": case "REMOVE": case "RELEASE": case "RECEIVE": {
        if (profile.target !== "standalone") fail("target", `${kind} needs the standalone target.`);
        extended = true;
        take();
        if (kind === "WHILE") {
          const test = expression(), inner = nested();
          close(kind, start);
          return { ...start, kind: "while", test, body: inner };
        }
        const id = name();
        if (kind === "BUFFER") {
          expect(":");
          return { ...start, kind: "buffer", name: id, type: oneOf(["List", "Text", "Map"]) };
        }
        if (kind === "INSERT") return { ...start, kind: "insert", name: id, key: expression(), value: expression() };
        if (kind === "PUSH" || kind === "REMOVE") {
          return { ...start, kind: kind === "PUSH" ? "push" : "remove", name: id, value: expression() };
        }
        return { ...start, kind: kind === "RECEIVE" ? "receive" : kind === "POP" ? "pop" : "release", name: id };
      }
      case "VAR":
        take();
        return { ...start, kind: "var", items: declarations(typeName, indent + 3) };
      case "SET": {
        take();
        const to = path(start, indent + 3);
        expect("=");
        return { ...start, kind: "set", to, value: expression() };
      }
      case "SORT": {
        take();
        const list = expression();
        let by: string | undefined, down = false, count: Expression | undefined;
        if (at("BY")) {
          take();
          by = name();
        }
        if (at("DOWN")) {
          take();
          down = true;
        }
        if (at("FIRST")) {
          take();
          count = expression();
        }
        return { ...start, kind: "sort", list, by, down, count };
      }
      case "LET": case "EMIT": {
        take();
        const id = name();
        if (kind !== "EMIT") expect("=");
        return { ...start, kind: kind === "LET" ? "let" : "emit", name: id, value: expression() };
      }
      case "STORE":
        take();
        return { ...start, kind: "store", offset: expression(), value: expression() };
      case "RETURN": {
        take();
        const hasValue = !at(newline) && !at("");
        if (pureBody) {
          if (!hasValue) fail("RETURN", "This PURE routine must return a value.");
          return { ...start, kind: "return", value: expression() };
        }
        if (hasValue) fail("RETURN", "An ENTRY uses EMIT for its outputs. Write RETURN by itself.");
        return { ...start, kind: "return" };
      }
      case "MARK":
        take();
        return { ...start, kind: "mark", name: name() };
      case "GO":
        take();
        expect("TO");
        return { ...start, kind: "goto", name: name() };
      case "WHEN": {
        take();
        const test = expression();
        expect("GO");
        expect("TO");
        return { ...start, kind: "when", test, name: name() };
      }
      case "REPEAT": {
        take();
        const count = expression();
        expect("LIMIT");
        const limit = integer("positive");
        const inner = nested();
        close("REPEAT", start);
        return { ...start, kind: "repeat", count, limit, body: inner };
      }
      case "IF": {
        take();
        const test = expression();
        const then = nested();
        let otherwise: Statement[] = [];
        if (at("ELSE")) {
          take();
          otherwise = nested();
        }
        close("IF", start);
        return { ...start, kind: "if", test, then, else: otherwise };
      }
    }
    // Keep the existing first error until this routine uses a standalone statement.
    if (extended && pureBody) return fail("STATEMENT", wanted("VAR, LET, SET, SORT, IF, REPEAT, WHILE or RETURN"));
    const extra = extended ? `WHILE, ${indent === 1 ? "BUFFER, " : ""}PUSH, POP, INSERT, REMOVE, RELEASE, RECEIVE, ` : "";
    return fail("STATEMENT", wanted(`VAR, LET, SET, SORT, STORE, EMIT, IF, REPEAT, ${extra}WHEN, GO, MARK or RETURN`));
  }

  function pure(): Pure {
    const start = node(2);
    const id = open();
    const params = at(")") ? [] : declarations(typeName);
    expect(")");
    skipLines();
    expect("->");
    const returns = at("FIXED") ? oneOf(["Fixed"]) : oneOf(legacyResults);
    endLine();
    indent = 1;
    const clauses: Pick<Pure, "requires" | "ensures"> = {};
    while (at("REQUIRES") || at("ENSURES")) {
      node(3);
      if (at("REQUIRES") && clauses.ensures) fail("SYNTAX", "Put REQUIRES before ENSURES.");
      const key = at("REQUIRES") ? "requires" : "ensures";
      take();
      (clauses[key] ??= []).push(expression());
      endLine();
    }
    pureBody = true;
    const statements = body();
    pureBody = false;
    if (!statements.length) fail("RETURN", "This PURE routine must return a value.");
    indent = 0;
    close("ROUTINE", start);
    endLine();
    const [first] = statements;
    const routine = { ...start, kind: "pure" as const, name: id, params, returns, ...clauses };
    return statements.length === 1 && first.kind === "return" && first.value
      ? { ...routine, value: first.value }
      : { ...routine, body: statements };
  }
  function entry(): Entry {
    const start = node(2);
    const id = open();
    const params = at(")") ? [] : declarations(portType);
    expect(")");
    endLine();
    expect("EFFECTS");
    node(3);
    expect("LOCAL");
    if (at("CHECKPOINTABLE")) {
      node(3);
      take();
    }
    let declared: string[] | undefined;
    if (at("USING")) {
      node(3);
      take();
      declared = [];
      if (at("NONE")) take();
      else list(() => {
        node(3);
        if (!services.includes(token.key)) fail("effect", wanted(services.join(", ") + " or NONE"));
        if (declared!.includes(token.key)) fail("duplicate", `${token.text} is already in USING.`);
        return take().toUpperCase();
      }, declared);
    }
    endLine();
    const yields: Item<YieldType>[] = [];
    do {
      expect("YIELDS");
      declarations(() => oneOf(["Int", "Bytes"]), 3, yields);
      endLine();
    } while (at("YIELDS"));
    let scratch = 0;
    if (at("SCRATCH")) {
      take();
      scratch = integer("unsigned");
      endLine();
    }
    indent = 1;
    const statements = body();
    if (!statements.length) fail("STATEMENT", "An ENTRY needs at least one statement.");
    indent = 0;
    close("ROUTINE", start);
    endLine();
    return { ...start, kind: "entry", name: id, params, yields, scratch, body: statements, ...(declared && { services: declared }) };
  }
  function open() {
    extended = false;
    take();
    expect("ROUTINE");
    const id = name();
    expect("(");
    return id;
  }

  function record(): RecordType {
    const start = node(2);
    take();
    const id = name();
    endLine();
    const fields: Item[] = [];
    do {
      declarations(typeName, 3, fields);
      endLine();
    } while (!at("END") && !at(""));
    close("RECORD", start);
    endLine();
    return { ...start, name: id, fields };
  }

  function header(keyword: "UNIT" | "USE") {
    if (!at(keyword)) fail("SYNTAX", wanted(keyword));
    const start = node(keyword === "UNIT" ? 1 : 2);
    take();
    const id = name();
    expect("VERSION");
    return { ...start, name: id, version: integer("unsigned") };
  }
  function names(depth: number, items?: string[]) {
    return list(() => {
      node(depth);
      return name();
    }, items);
  }
  function unit(): Unit {
    const result: Unit = { ...header("UNIT"), uses: [], exports: [], records: [], routines: [] };
    endLine();
    while (at("USE")) {
      if (++uses > limits.uses) fail("dependency-limit", `A sheet has at most ${limits.uses} USE lines.`);
      const use = header("USE");
      expect("ONLY");
      result.uses.push({ ...use, only: names(3) });
      endLine();
    }
    while (at("EXPORT")) {
      take();
      names(2, result.exports);
      endLine();
    }
    let started = false;
    while (at("PURE") || at("ENTRY") || at("RECORD")) {
      if (at("RECORD")) result.records.push(record());
      else if (at("PURE")) result.routines.push(pure());
      else {
        if (started) fail("ENTRY", "A unit has only one ENTRY.");
        started = true;
        result.routines.push(entry());
      }
    }
    if (!result.routines.length && !result.records.length) fail("ROUTINE", wanted("RECORD, PURE ROUTINE or ENTRY ROUTINE"));
    close("UNIT", result);
    if (!at(result.name.toUpperCase())) fail("BLOCK", wanted("the unit name " + result.name));
    return result;
  }

  function printUnit(): Unit {
    const start = node(1), entry = node(2), yieldAt = node(3), emit = node(3), ret = node(3);
    take();
    const value = expression(4);
    endLine();
    if (!at("")) fail("LINE", "A PRINT sheet has one expression. Use a UNIT to write multiple statements.");
    return {
      ...start, name: "Hello", version: 1, uses: [], exports: ["main"], records: [], routines: [{
        ...entry, kind: "entry", name: "main", params: [], yields: [{ ...yieldAt, name: "message", type: "Bytes" }],
        scratch: 0, print: true, body: [{ ...emit, kind: "emit", name: "message", value }, { ...ret, kind: "return" }],
      }],
    };
  }

  // The lexer has already read UNIT. Stop at the closing name, before looking at the following
  // line. This keeps comments, bad tokens and the next header out of the saved parse and cost.
  function readUnit(print = false) {
    const read = print ? printUnit : unit;
    if (!cache) return read();
    const start = pos - token.text.length;
    for (const [ast, item] of cache.syntax) {
      if (item.profile !== profile || ast.library !== library || ast.line !== token.line || ast.column !== token.column
        || uses + ast.uses.length > limits.uses || !source.startsWith(item.raw, start)) continue;
      const end = start + item.raw.length;
      if (print && end !== source.length) continue;
      if (end < source.length && !/[ \t!\r\n]/.test(source[end])) continue;
      if (!reuse(meter, item)) break;
      pos = end;
      line = item.line;
      column = item.column;
      uses += ast.uses.length;
      remember(cache.syntax, ast, item, unitCapacity(limits));
      cache.stats.parseHits++;
      return ast;
    }
    cache.stats.parsed++;
    const { work, nodes } = meter;
    const ast = read();
    const raw = source.slice(start, pos);
    const key = JSON.stringify([!!library, ast.line, ast.column, raw]);
    remember(cache.syntax, ast, { profile, raw, key, line, column, work: meter.work - work, nodes: meter.nodes - nodes }, unitCapacity(limits));
    return ast;
  }

  try {
    if (source.length > limits.source) {
      throw new LedgerError("input-limit", `The ${library ? "library" : "sheet"} has ${source.length} characters. The limit is ${limits.source}.`, { line: 1, column: 1, library });
    }
    meter.charge(source.length);
    advance();
    skipLines();
    if (!library && at("PRINT")) return [readUnit(true)];
    const units: Unit[] = [];
    do {
      if (units.length && !at("UNIT")) fail("UNIT", "Only another UNIT may follow END UNIT.");
      if (units.length === limits.units) fail("inputs", `A sheet holds at most ${limits.units} units.`);
      units.push(readUnit());
      take();
      endLine();
    } while (!at(""));
    return units;
  } catch (error) {
    if (error instanceof LedgerError) error.settle(token);
    throw error;
  }
}
