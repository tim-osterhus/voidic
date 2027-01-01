# Voidic language guide

Voidic runs Ledger Blocks programs on a bounded virtual machine (VM). A program reads named input arrays, computes with local values, and emits labeled results. These examples use Voidic 0.5.0 and start in the directory containing the launchers. Use `./voidic` in a POSIX shell or `.\voidic.cmd` in PowerShell, where `Get-Content -Raw FILE |` substitutes for input redirection from `FILE`. See the [README](README.md) for installation and the Node API.

## From a first line to a scoring rule

Save a first calculation as `hello.vic`. A sheet can consist of one `PRINT` expression whose value is an `Int` or `Bytes`. This shorthand runs with no ports and prints under the label `message`. It belongs at the top level of a sheet.

```text
PRINT (+ 2 3)
```

Run `./voidic run hello.vic` or `.\voidic.cmd run hello.vic` to see `message: 5`. In an authoring session, Full shows the same calculation as a unit with an entry, an explicit output declaration and `EMIT`. You can use the projection as a starting point for an explicit sheet. See [how to open it in a session](#edit-and-debug-in-a-session).

The scoring example grows this pattern into an entry that reads data and emits a calculated result. The entry calls a shared library by name. Both clients use `USE Scoring VERSION 1 ONLY route_score`.

- `scoring.vic` defines `route_score` and its helper `weighted`. The rating is an integer from 0 through 1000, where 1000 represents a full rating. The helper multiplies that value by 0.875 using `Fixed`. The scorer subtracts 0.125 for each of up to four delays, using `IF` to stop the score falling below zero. The two routines have separate call frames, and their contracts check the rating, delay count and nonnegative result.
- `score.vic` takes the first element of each of two named ports. It converts the `Fixed` score to text before emitting it.
- `compare.vic` calls the same rule for two routes with inputs in the source.

```sh
printf '%s\n' '{"ratings":[1000],"delays":[3]}' |
  ./voidic run examples/score.vic --library examples/scoring.vic
./voidic run examples/compare.vic --library examples/scoring.vic
```

```powershell
'{"ratings":[1000],"delays":[3]}' |
  .\voidic.cmd run examples/score.vic --library examples/scoring.vic
.\voidic.cmd run examples/compare.vic --library examples/scoring.vic
```

The first run prints `score: 0.500`. The comparison prints `first: 0.500` and `second: 0.656`. The second route starts at 0.750 and has no delays. Its exact weighted score, 0.65625, rounds to 0.656. These inputs work on `standalone` and on the Manila station target. A rating of `-1` faults at the library's `REQUIRES` clause in `weighted`. Try `PRINT (+ 2 TRUE)` for a type error in the shorthand. Replacing the same expression in the expanded sheet gives the corresponding type error there.

## Read a route sheet

[Route](examples/route.vic) computes a speed in whole meters per minute for each leg of a trip. The distance and duration units are a convention of this example. The language treats both values as integers.

```text
UNIT Route VERSION 1
EXPORT analyze

ENTRY ROUTINE analyze(distances: Port<Int>, minutes: Port<Int>)
  EFFECTS LOCAL USING NONE
  YIELDS speed: Int
  VAR row: Int
  REPEAT (size distances) LIMIT 8
    EMIT speed (/ distances[row] minutes[row])
    SET row = (+ row 1)
  END REPEAT
  RETURN
END ROUTINE
END UNIT Route
```

- `UNIT` names a versioned module. `EXPORT analyze` makes the entry available to run. A runnable sheet has one exported `ENTRY ROUTINE`.
- The two named ports are read-only. `YIELDS` declares the output tags and their types. `USING NONE` declares an interface with no services.
- `VAR row: Int` starts at zero. `REPEAT` evaluates its count on entry to the loop and checks it against `LIMIT`. Each pass reads the two values at the current zero-based index, emits the quotient, then increments `row`.
- Expressions are prefix forms. `(/ x y)` divides `x` by `y`, and `(+ row 1)` adds one. Use spaces between arguments. `!` starts a comment through the end of the line. Keywords and names are case-insensitive.

```sh
./voidic run examples/route.vic < examples/trip.json
```

The supplied JSON object contains `distances: [120, 90]` and `minutes: [60, 30]`. The run prints two lines.

```text
speed: 2
speed: 3
```

For this sheet, supply matching arrays of up to eight values and use a nonzero duration for each leg. A shorter `minutes` array can fault on indexing. With zero legs, the loop emits nothing. In a standalone run with ports, pipe a UTF-8 JSON object or explicitly select the data with `--input FILE`. A sheet without ports can run without stdin.

## Values and operations

| Form | Meaning |
| --- | --- |
| `Int` | Signed 32-bit integer, from −2,147,483,648 to 2,147,483,647. |
| `Bool` | `TRUE` or `FALSE`, used in conditions. |
| `Fixed` | Signed 32-bit thousandths, from −2,147,483.648 through 2,147,483.647. Use `(fixed 1500)` for 1.500. |
| `Port<Int>`, `Port<Byte>` | Named, read-only arrays for the entry. A byte port accepts values from 0 to 255 and reads each element as an `Int`. |
| `Bytes`, `Bytes[16]` | A byte string and a local slot with space for up to 16 bytes. Double-quoted literals use printable ASCII. Byte-string indices return integers. |
| `Int[8]`, `Reading[2]` | Fixed-length local lists. Here `Reading` is a declared record type. Use `items[i]` for one element, `item.field` for one record field, and `items.field` to address a scalar field across a list of records. |
| `YIELDS speed: Int, report: Bytes` | Output declarations. Each `EMIT` appends a result in execution order. Text output renders nonprinting bytes as `\xNN`. |

Use `VAR` for mutable storage and `SET` to assign a value. New integers, fixed-point numbers, booleans and byte strings start at zero, zero thousandths, false and empty, including when they are fields or list elements. `LET name = expression` binds an immutable `Int`, `Bool` or `Fixed`. Locals are visible after their declaration in the enclosing block.

| Task | Forms |
| --- | --- |
| Integer arithmetic | `(+ a b)`, `(- a b)`, `(* a b)`, `(/ a b)`, `(mod a b)`. Division truncates toward zero, and `mod` gives the remainder. Overflow and zero divisors raise faults. |
| Compare and branch | `(< a b)`, `(<= a b)`, `(> a b)`, `(>= a b)` compare a pair of integers or a pair of fixed-point numbers. `(= a b)` compares two values of the same `Int`, `Fixed`, `Bool` or `Bytes` type. Use `(not condition)` and `IF condition … ELSE … END IF`. Nest `IF` blocks to combine conditions that need short-circuit evaluation. |
| Traverse or search | `(size data)`, `(sum data)`, `(min data)`, `(max data)`, `(count data value)`, `(find data value)`. The last five forms take an optional final count to operate on a prefix. `sum` of an empty list is zero, `min` and `max` need an element, and `find` returns −1 when absent. |
| Sort local lists | `SORT data` orders an integer list. For records, use `SORT data BY field` with an integer field. `DOWN` requests descending order and `FIRST count` limits the sort to a prefix. |
| Construct and slice text | `(text number)` writes integer or fixed-point digits, `(char byte)` makes one byte, `(join first second)` joins byte strings, and `(slice data start length)` copies a span of text or byte-valued elements. |
| Use private scratch bytes | Declare `SCRATCH n` after `YIELDS`, write with `STORE offset value`, read with `(load offset)`, and copy a span with `(slice start length)`. Scratch space belongs to the execution. |

`IF` evaluates one branch. `REPEAT count LIMIT n` accepts counts from zero through the declared positive bound, inclusive. For forward control flow in an entry, `GO TO label` or `WHEN condition GO TO label` targets a later `MARK label` in the same block and cannot skip a declaration. Declare `VAR test: Bool` in scope before a `WHEN` that evaluates a comparison directly, as in `WHEN (> row 0) GO TO done`. An entry finishes with `RETURN` on every path.

### Calculate with thousandths

`(fixed n)` interprets an `Int` as thousandths. `(scaled f)` returns that raw `Int`, so `(scaled (fixed -1500))` is `-1500`. Convert explicitly when mixing types. Write fractional constants with `fixed` and an integer argument. Both operands of fixed-point `+`, `-`, `*` or `/` must be `Fixed`. Addition and subtraction work in thousandths directly. Multiplication and division use exact intermediates and round to the nearest thousandth, with ties away from zero. The sign is applied after rounding the magnitude.

`(text (* (fixed -1) (fixed 500)))` gives `"-0.001"`. `(text (/ (fixed 1000) (fixed 3000)))` gives `"0.333"`. Formatting always keeps three fractional digits, including `"0.000"` for zero. A result outside the signed range faults with `E_OVERFLOW`, and a zero divisor faults with `E_ZERO_DIVISOR`. `mod` and integer collection reductions still take integers. Ports still carry integers or bytes. For `EMIT` and `PRINT`, use `scaled` for the raw integer or `text` for decimal display.

Some legacy diagnostics for declarations, `LET`, `REQUIRES` and `ENSURES` list only `Int` and `Bool` or omit `Fixed` from the suggested types. The scalar rules above and below describe where `Fixed` is accepted.

## Units, imports, and pure routines

A source file may hold multiple units. Each dependency is explicit. `USE Units VERSION 1 ONLY as_units` selects that exact unit version and one exported name. Imports can resolve to another unit in the source or to an explicitly supplied library. A library provides pure routines and record types, and imports cannot form cycles.

The shipped [summary](examples/summary.void) and [units library](examples/units.void) use the supported legacy `.void` extension. The summary calls `(as_units (sum readings))` to convert a sum of thousandths to whole units. The library supplies the pure routine, which returns `(/ thousandths 1000)`.

```sh
printf '%s\n' '{"readings":[1250,750,3000],"flags":[0,1,1]}' |
  ./voidic run examples/summary.void --library examples/units.void
```

```text
sample count: 3
whole units: 5
flag total: 2
```

A `PURE ROUTINE` computes a value from its arguments. A body with a single `RETURN expression` is still expanded where it is called. The existing single-expression collection parameters and byte strings remain available. A `Bytes` expression passed to one of these routines is built where the parameter is used. Multiple uses can build it again, and an unused parameter can leave it unevaluated.

A body with several statements takes and returns scalar values (`Int`, `Bool` or `Fixed`) in its own frame. These arguments are evaluated once, left to right. The frame has its own locals and loop state. Use `VAR`, `LET`, `SET`, `IF` and bounded `REPEAT` to compute a result and `RETURN expression` on every path. Parameters are read-only. Pass required inputs as arguments. The entry owns ports, scratch and output. Backrooms targets require acyclic routine calls. Standalone permits recursive and mutually recursive call cycles with at least one framed routine in each cycle. Cycles made entirely of inline expansions are refused. `USE` dependencies must remain acyclic on both targets.

With scalar parameters and a scalar result, place `REQUIRES` and `ENSURES` clauses before the routine body. Each condition must be boolean. `REQUIRES` runs on call, and `ENSURES` runs on every return with the returned value available as `result`. A failed condition faults at its source.

Save the following as `inspection.vic` to try a record list, a pure routine, and a text result together.

```text
UNIT Inspection VERSION 1
EXPORT describe

RECORD Reading
  quantity: Int, accepted: Bool
END RECORD

PURE ROUTINE double(value: Int) -> Int
  REQUIRES (>= value 0)
  ENSURES (>= result value)
  RETURN (* value 2)
END ROUTINE

ENTRY ROUTINE describe()
  EFFECTS LOCAL USING NONE
  YIELDS report: Bytes
  VAR entries: Reading[2], message: Bytes[16]
  SET entries[0] = (Reading 4 TRUE)
  SET entries[1] = (Reading 7 FALSE)
  LET total = (sum entries.quantity)
  IF entries[0].accepted
    SET message = (join "total " (text (double total)))
  ELSE
    SET message = "skipped"
  END IF
  EMIT report message
  RETURN
END ROUTINE
END UNIT Inspection
```

`./voidic run inspection.vic` prints `report: total 22`.

## Standalone control and storage

Use `WHILE condition … END WHILE` in an entry or a framed pure routine. The condition is `Bool` and is evaluated before each pass. The body is a nested block and the debugger can stop at the condition on each iteration. Use `REPEAT … LIMIT` when you want a declared iteration ceiling. Recursion uses a new frame per live call and can exceed the compiler's source nesting limit, subject to the host's separate frame and memory quotas. `REQUIRES` and `ENSURES` still check every applicable call and return. The tape and depth examples exercise these forms. See the [quickstart](README.md#run-standalone-examples).

In the outer `ENTRY ROUTINE` block, declare buffers on separate lines with `BUFFER left: List`, `BUFFER word: Text` or `BUFFER index: Map`. Each starts empty. Names are case-insensitive and must be distinct from other bindings. Declare a buffer above its first use. Buffer operations can appear in nested entry blocks. Buffers are private to the entry, including when it calls a pure routine.

| Buffer | Contents and operations |
| --- | --- |
| `List` | A sequence of signed `Int` values. `PUSH left value` appends one value. `POP left` discards the last value. `(item left ix)` returns one element by zero-based index. |
| `Text` | A byte sequence backed by unsigned 8-bit elements. `PUSH word value` takes an `Int` from 0 to 255. `POP word` discards the last byte. `(item word ix)` returns a byte as `Int`. To emit one byte as text, use `(char (item word ix))` with a `Bytes` yield. |
| `Map` | Unordered signed `Int` keys and values. `INSERT index key value` adds a key or replaces its value. `REMOVE index key` deletes the pair. `(item index key)` reads a value and `(contains index key)` tests for presence. Deletion may move the last pair into the vacated slot. |

Use `(used name)` to read the current element or pair count as `Int`. `POP` on an empty sequence and `item` at an invalid sequence index fault with `E_BOUNDS`. A byte outside 0–255 faults with `E_BYTE`. Reading or removing a missing map key faults with `E_MISSING_KEY`. Test with `contains` first when a missing key is expected. These forms take a declared buffer as the first argument. Ordinary pure calls with the names `used`, `item` or `contains` continue to work with other arguments.

List elements use four bytes, text elements one byte, and map pairs eight bytes in contiguous typed arrays. On growth, capacity doubles from one element or pair. Both old and new capacities must fit while the VM copies the data. `POP` and `REMOVE` reduce the used count and keep capacity for reuse. `RELEASE name` empties a buffer and returns its accounted allocation to the guest. Refused work or allocation leaves the buffer operation uncommitted. The work budget charges for each row, element operations, the entire occupied map scan even on an early hit, and the slots initialized and copied during growth. Batch traces describe retained instruction rows. They omit individual storage work units such as each searched or copied slot.

`RECEIVE event` reads the next host event into a `VAR event: Int` declared in scope. With an empty input queue, a portable tape waits at the statement. Supply signed `Int` events with `slice(maxRows, incoming)` and drain output between slices. Ports remain separate read-only arrays supplied at startup. A synchronous batch run that reaches `RECEIVE` without an event refuses with `E_INPUT_REQUIRED`. See [how to host a dynamic job](README.md#host-a-dynamic-standalone-job).

## Limits and costs

`check` compiles a sheet and summarizes its target, indexed instruction count and compiler work. For bounded programs it reports simulated RAM, including instructions, inputs and the peak call path, and an upper bound on execution work. This estimate includes work along reachable call paths and counts bounded loops at their declared limits. For dynamic programs it reports unknown execution work and initial simulated RAM. The debugger shows live and peak guest bytes as execution proceeds. Work units (`W`) are an accounting measure. Each executed instruction costs at least one W. Operations such as scans, large copies, sorts and setting up a call frame can cost more. A source-level step may execute several instructions. A successful check leaves data-dependent conditions such as nonzero divisors to execution.

```sh
./voidic check examples/route.vic --profile manila
./voidic check examples/route.vic --profile reception
```

The Manila check estimates 4,156 bytes and at most 51 W, assuming 512 input values per port. Reception refuses that RAM estimate with `E_RAM`. Both station checks use maximum port lengths, so a Reception run with the short trip fixture can fit. Simulated station `run` and `debug` calculate admission using the supplied lengths, while the work estimate still accounts for declared loop bounds. The estimate counts VM bytes and work, independent of the host process's memory and elapsed time.

The CLI defaults to `standalone` for source. Station targets `manila`, `reception`, and `intake` use the Backrooms compatibility bounds and add one-shot RAM and work admission. Those targets require acyclic calls, declared loop ceilings and fixed-capacity storage. In a standalone dynamic run, live guest allocation can grow within the host's quota and the profile memory limit. Ordinary runs and debugger steps are finite. A portable host can renew work explicitly for a continuing job. See the [profile definitions](ledger/meter.ts) for the available counters and stock values.

The same [`tape.vic`](examples/tape.vic) sheet shows the difference between the targets. The standalone check reports unknown work and an initial allocation. The Manila check exits with status 1 and `E_TARGET` because the compatibility profile disallows growable buffers.

```sh
node bin/voidic.mjs check examples/tape.vic
node bin/voidic.mjs check examples/tape.vic --profile manila
```

## Faults and the debugger

`run` succeeds with result lines on stdout. On a runtime fault, it returns status 1 with a diagnostic on stderr and no partial result lines on stdout. Use `debug` to see the source position, current locals, accumulated work, and any output emitted before the stop. `--break LINE` sets a breakpoint in the sheet. A breakpoint on a non-executable line moves forward to the next eligible line. `--steps N` takes source-level steps over calls from that breakpoint or from entry. Use `--step-in N` to enter calls and `--step-out N` to resume to the caller, optionally after steps in. At entry, stepping out runs to completion, a fault or a wait. For pauses and faults in framed calls, the CLI shows the caller and callee locations.

```sh
./voidic debug examples/route.vic --break 9 --steps 2 < examples/bad-trip.json
./voidic debug examples/route.vic < examples/bad-trip.json
```

The first command pauses before the `EMIT` on the second leg at line 9, with `row = 1`, 8 W charged, and `speed: 2` already emitted. The second runs until that statement faults with `E_ZERO_DIVISOR` at 11 W. The failing row's `minutes[1]` is zero. For an out-of-range index, `E_BOUNDS` identifies the array and attempted position. Input errors can instead point to a missing or invalid port at its declaration.

The scoring sheet has a call to `route_score` on line 8. Four steps in reach the first `REQUIRES` in `weighted`, at line 5 of the library. Add `--step-out 1` to pause back in `route_score` at line 17 with `total = 0.875`.

```sh
printf '%s\n' '{"ratings":[1000],"delays":[3]}' |
  ./voidic debug examples/score.vic --library examples/scoring.vic --break 8 --step-in 4
```

```powershell
'{"ratings":[1000],"delays":[3]}' |
  .\voidic.cmd debug examples/score.vic --library examples/scoring.vic --break 8 --step-in 4
```

### Edit and debug in a session

`createSession` is an in-memory API for a host building an editor. Use `view()` for the current draft, display source, imports, requested effects, costs, diagnostics and paused execution. `setLayout("full")` expands a valid short print for display. It keeps the authored draft, edit history, permissions and active tape intact, including when the draft contains errors. Use `edit(source)` to replace the draft and `undo()` or `redo()` to move through edits.

Add `view().displayLineOffset` to a line number in the current `draft` to locate that line in the displayed `source`. It is 5 for a valid `PRINT` projected in Full and 0 otherwise. Library lines and pauses from an earlier `execution.source` use their own source coordinates.

A near-limit `PRINT` can expand past the profile's `source` limit in Full. When `view().projectionWarning` appears, use `view().draft` when copying source for execution. The session still runs the original shorthand. Undo and redo share up to 64 recorded drafts and 262,144 accounting units by default. Each saved draft costs its UTF-16 length plus one unit. A new edit clears redo. The session trims older entries to fit, and a draft that cannot fit clears older entries in its history direction to avoid skipping an edit. Set `historyUnits` to a lower limit or to zero to disable history. `history()` reports usage, the unit limit and undo and redo counts. This draft history has its own budget separate from tape snapshots.

Use `setBreakpoints` with one-based sheet lines or library positions of the form `{ line: N, library: true }`. `start(inputs)` opens the current draft at entry. `run(inputs)` starts a fresh tape and runs to the first breakpoint, completion, fault or wait. After a stop, `resume()` continues the active tape. `step()`, `stepIn()` and `stepOut()` act on that tape, even while the draft changes. A checkpoint can restore the active execution independently of later edits. Call `.release()` on its restore function when you finish restoring. For an active dynamic standalone tape, the session also exposes `slice`, `drain` and `stats` and accepts job quota overrides in the `jobLimits` session option.

For a framed stop, use `view.stack?.at(-1)?.library` to tell whether `TapeView.line` is in the library or the sheet. An inlined routine retains the statement stop in its calling frame, including across files. If an inlined expression faults, its diagnostic gives the expression's actual source location.

The host can supply a profile, library source and a fixed set of service permissions when creating the session. The default profile is `backrooms` and the default permission set is empty. Under the compatibility profile, the shared effects policy identifies service requests from the entry's port and yield names. The session checks those requests against the supplied permissions before opening a tape. `USING` declares requirements in source. The host supplies actual inputs and handles output.

Save the following as `scoring-session.mjs` in the package directory and run `node scoring-session.mjs`. It prints the expanded first calculation, stops in two nested library frames and finishes twice from the same checkpoint.

```js
import { readFileSync } from "node:fs";
import { createSession } from "voidic";

const library = readFileSync("examples/scoring.vic", "utf8");
const author = createSession({ source: "PRINT (+ 2 3)", library });
console.log(author.run().view.output[0]); // message: 5
author.setLayout("full");
console.log(author.view().source);

author.edit(readFileSync("examples/score.vic", "utf8"));
author.setBreakpoints([{ line: 16, library: true }]);
author.run({ ratings: [1000], delays: [3] });
console.log(author.stepIn().stack.map(frame => frame.name).join(" > ")); // main > route_score > weighted
const restore = author.checkpoint();
console.log(author.resume().output[0]); // score: 0.500
restore();
console.log(author.resume().output[0]); // score: 0.500
restore.release();
```

## Files and permissions

The CLI reads source and any library from explicit arguments. On `standalone`, `run` and `debug` can read the named `--input` file, and `run` can save a new report with `--save FILE`. Station jobs take data on stdin and send output to stdout. The CLI rejects desktop data file options for a station before touching those paths. Output paths must be new.

Programs can compute on their declared inputs, scratch, and locals and emit declared outputs. Station service declarations restrict the interface by checking reserved port and yield names. The standalone target treats those names as ordinary identifiers. The host supplies all input data and decides how to handle output. A `USING` declaration never opens files or enables network or device access.

## Build and replay a Voidtape

Build the route example for Manila and replay the new file. Use a fresh path for each build. In a POSIX shell, `mktemp -d` creates a temporary directory. The examples remove the tape after replay.

```sh
work=$(mktemp -d)
./voidic build examples/route.vic --profile manila --out "$work/route.vit"
./voidic run "$work/route.vit" < examples/trip.json
rm "$work/route.vit"
rmdir "$work"
```

In PowerShell, create a uniquely named directory under your temporary directory.

```powershell
$work = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) "voidic-$([guid]::NewGuid())")
$tape = Join-Path $work.FullName 'route.vit'
.\voidic.cmd build examples/route.vic --profile manila --out $tape
Get-Content -Raw examples/trip.json | .\voidic.cmd run $tape
Remove-Item -LiteralPath $tape
Remove-Item -LiteralPath $work.FullName
```

The replay prints the same two speeds and uses the embedded Manila target. A `Voidtape/1` file includes the source, any library, indexed VM instructions, frame metadata, target, and runtime requirements. A dynamic program records `null` in `program.worst`, where the Node API reports `Infinity`. `check`, `run`, and `debug` require the exact runtime version and recompile the included source. They compare the regenerated build before executing freshly compiled instructions. If you pass `--profile` for a tape, it must match the tape's target. Supply the library with `--library` at build time. When debugging a built tape, locations in its embedded library have a `#library` suffix.

Rebuild older tapes from their source and library for 0.5.0. If you only have the old `Voidtape/1` JSON file, recover the `source` and any nonempty `library` string as UTF-8 source files, then rebuild with the saved `target`. The version field records what produced the build and is part of the comparison. See [upgrade notes](README.md#upgrade-from-v030).

The proof preview uses `.vic.pf` proof input and `.vic.cert` binary certificates, separate from `.vit` builds. See the [proof guide](proof/README.md) for the supported claims and replay commands. `REQUIRES` and `ENSURES` perform runtime checks on routine calls and returns.
