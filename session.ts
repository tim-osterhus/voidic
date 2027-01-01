/** An in-memory authoring session around the portable compiler and debugger. */
import { openTape, type PortData } from "./ledger.ts";
import { compile, type Program } from "./ledger/compile.ts";
import { requiredEffects, services } from "./ledger/effects.ts";
import { parse, type Entry, type Use } from "./ledger/front.ts";
import { backrooms, checkProfile, LedgerError, Meter, report, type Profile } from "./ledger/meter.ts";
import { jobLimits, type JobLimits } from "./ledger/storage.ts";
import type { Breakpoint, Checkpoint, DebugTape, TapeView } from "./ledger/tape.ts";

export type SessionLayout = "simple" | "full";

export interface SessionOptions {
  source?: string;
  layout?: SessionLayout;
  library?: string;
  profile?: Profile;
  /** Service permissions from the host. The session takes a frozen copy. */
  permissions?: readonly string[];
  /** Host-only limits for each dynamic job opened by the session. */
  jobLimits?: Partial<JobLimits>;
  /** Undo and redo share this many UTF-16 units, including one extra unit per saved draft. */
  historyUnits?: number;
}

const historyCeiling = 256 * 1024;
const historyEntries = 64;

interface Analysis {
  draft: string;
  entry?: Entry;
  uses: Use[];
  program?: Program;
  error?: LedgerError;
}

function expandPrint(source: string, entry: Entry, output: Program["outputs"][number]) {
  const parts = source.split(/(\r\n?|\n)/);
  const line = (entry.line - 1) * 2, column = entry.column - 1;
  const raw = parts[line];
  parts[line] = `${raw.slice(0, column)}EMIT message${raw.slice(column + "PRINT".length)}`;
  const header = [
    "UNIT Hello VERSION 1", "EXPORT main", "ENTRY ROUTINE main()", "  EFFECTS LOCAL", `  YIELDS message: ${output.type}`,
  ];
  return {
    source: [...header, parts.join(""), "  RETURN", "END ROUTINE", "END UNIT Hello"].join(parts[1] ?? "\n"),
    displayLineOffset: header.length,
  };
}

function checkedLayout(layout: SessionLayout) {
  if (layout !== "simple" && layout !== "full") throw new TypeError("Expected a simple or full layout.");
  return layout;
}

function copyBreakpoint(breakpoint: Breakpoint): Breakpoint {
  return typeof breakpoint === "number" ? breakpoint : { ...breakpoint };
}

/** Edit the authored draft with edit/undo/redo. In Full, source may display an explicit projection. */
export function createSession(options: SessionOptions = {}) {
  const { library = "", profile = backrooms, historyUnits = historyCeiling } = options;
  checkProfile(profile);
  const permissions = Object.freeze([...new Set((options.permissions ?? []).map(name => name.toUpperCase()))]);
  if (permissions.some(name => !services.includes(name))) throw new TypeError("Unknown Voidic service permission.");
  const quotas = jobLimits(options.jobLimits);
  if (!Number.isSafeInteger(historyUnits) || historyUnits < 0 || historyUnits > historyCeiling) {
    throw new RangeError(`Expected historyUnits between 0 and ${historyCeiling}.`);
  }

  let draft = options.source ?? 'PRINT "Hello, world!"';
  let layout = checkedLayout(options.layout ?? "simple");
  let breakpoints: Breakpoint[] = [];
  let analysis: Analysis | undefined;
  let active: { source: string; tape: DebugTape; dynamic: boolean } | undefined;
  const before: string[] = [], after: string[] = [];
  let retained = 0;

  function clear(stack: string[]) {
    for (const source of stack) retained -= source.length + 1;
    stack.length = 0;
  }

  function remember(stack: string[], source: string) {
    const units = source.length + 1;
    if (units > historyUnits) {
      // Do not leave older states across a draft that could not be recorded.
      clear(stack);
      return;
    }
    stack.push(source);
    retained += units;
    while (retained > historyUnits || before.length + after.length > historyEntries) {
      retained -= stack.shift()!.length + 1;
    }
  }

  function changeDraft(source: string) {
    draft = source;
    analysis = undefined;
  }

  function travel(from: string[], to: string[]) {
    const source = from.pop();
    if (source === undefined) return;
    retained -= source.length + 1;
    remember(to, draft);
    changeDraft(source);
  }

  function inspect() {
    if (analysis?.draft === draft) return analysis;
    const current: Analysis = { draft, uses: [] };
    try {
      const units = parse(draft, new Meter(profile));
      const root = units.find(unit => unit.routines.some(routine => routine.kind === "entry"));
      current.entry = root?.routines.find((routine): routine is Entry => routine.kind === "entry");
      current.uses = root?.uses ?? [];
      current.program = compile(draft, new Meter(profile), library);
    } catch (error) {
      if (!(error instanceof LedgerError)) throw error;
      current.error = error;
    }
    analysis = current;
    return current;
  }

  const requested = (entry?: Entry) => entry ? requiredEffects(entry, profile) : [];
  const missing = (effects: readonly string[]) => effects.filter(service => !permissions.includes(service));

  function view() {
    const { entry, uses, program, error } = inspect();
    const requestedEffects = requested(entry);
    const display = layout === "full" && entry?.print && program
      ? expandPrint(draft, entry, program.outputs[0])
      : { source: draft, displayLineOffset: 0 };
    const oversized = display.displayLineOffset > 0 && display.source.length > profile.limits.source;
    return {
      draft, layout, source: display.source,
      /** Add to a line in draft to locate it in source. Tape locations still refer to execution.source or the library. */
      displayLineOffset: display.displayLineOffset,
      ...(oversized && { projectionWarning: `The Full projection exceeds the source limit of ${profile.limits.source} UTF-16 units. Run the original PRINT draft.` }),
      canUndo: before.length > 0, canRedo: after.length > 0,
      permissions, requestedEffects, missingPermissions: missing(requestedEffects),
      declaredEffects: entry?.services?.slice(),
      breakpoints: breakpoints.map(copyBreakpoint),
      inputs: program?.inputs.map(input => ({ ...input })), outputs: program?.outputs.map(output => ({ ...output })),
      uses: uses.map(({ name, version, only }) => ({ name, version, only: only.slice() })),
      costs: program && { compile: program.work, worst: program.worst },
      diagnostic: error && { code: error.code, message: error.message, line: error.line, column: error.column, library: error.library },
      execution: active && { source: active.source, worst: active.tape.worst, bytes: active.tape.bytes, view: active.tape.view() },
    };
  }

  function start(inputs: PortData = {}): { view: TapeView } | { error: string; line?: number } {
    const { entry, program, error } = inspect();
    if (error) return { error: report(error), ...(!error.library && { line: error.line }) };
    const denied = missing(requested(entry));
    if (denied.length) {
      const refused = new LedgerError("permission", `The host has not allowed ${denied.join(", ")}.`, entry);
      return { error: report(refused), line: refused.line };
    }
    const opened = openTape(draft, inputs, library, () => program!, profile, quotas);
    if ("error" in opened) return opened;
    active = { source: draft, tape: opened.tape, dynamic: program!.dynamic === true };
    return { view: opened.tape.view() };
  }

  function resume() { return active?.tape.run(breakpoints); }
  const job = () => active?.dynamic ? active.tape : undefined;

  return {
    view, start, resume,
    setLayout(next: SessionLayout) { layout = checkedLayout(next); },
    setBreakpoints(next: readonly Breakpoint[]) { breakpoints = next.map(copyBreakpoint); },
    edit(source: string) {
      if (source === draft) return;
      clear(after);
      remember(before, draft);
      changeDraft(source);
    },
    undo() { travel(before, after); },
    redo() { travel(after, before); },
    history() { return { units: retained, limit: historyUnits, undo: before.length, redo: after.length }; },
    run(inputs: PortData = {}) {
      const opened = start(inputs);
      return "error" in opened ? opened : { view: resume()! };
    },
    step() { return active?.tape.step(); },
    stepIn() { return active?.tape.stepIn(); },
    stepOut() { return active?.tape.stepOut(); },
    slice(maxRows: number, incoming?: readonly number[]) { return job()?.slice(maxRows, incoming); },
    drain() { return job()?.drain(); },
    stats() { return job()?.stats(); },
    checkpoint() {
      if (!active) return;
      let saved: { source: string; dynamic: boolean; restore: Checkpoint } | undefined = {
        source: active.source, dynamic: active.dynamic, restore: active.tape.checkpoint(),
      };
      function restore() {
        if (!saved) throw new LedgerError("checkpoint-released", "This checkpoint has been released.");
        active = { source: saved.source, tape: saved.restore(), dynamic: saved.dynamic };
        return active.tape.view();
      }
      restore.release = () => {
        saved?.restore.release();
        saved = undefined;
      };
      return restore;
    },
  };
}
