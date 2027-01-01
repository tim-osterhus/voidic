# Voidic language guide

Voidic v0.3.0 runs Ledger Blocks programs on a bounded virtual machine. A program reads named input arrays, computes with local values, and emits labeled results. This guide uses the POSIX launcher from the project directory. See the [README](README.md) for the Windows launcher and Node API.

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
| `Port<Int>`, `Port<Byte>` | Named, read-only arrays for the entry. A byte port accepts values from 0 to 255 and reads each element as an `Int`. |
| `Bytes`, `Bytes[16]` | A byte string and a local slot with space for up to 16 bytes. Double-quoted literals use printable ASCII. Byte-string indices return integers. |
| `Int[8]`, `Reading[2]` | Fixed-length local lists. Here `Reading` is a declared record type. Use `items[i]` for one element, `item.field` for one record field, and `items.field` to address a scalar field across a list of records. |
| `YIELDS speed: Int, report: Bytes` | Output declarations. Each `EMIT` appends a result in execution order. Text output renders nonprinting bytes as `\xNN`. |

Use `VAR` for mutable storage and `SET` to assign a value. New integers, booleans, and byte strings start at zero, false, and empty, including when they are fields or list elements. `LET name = expression` binds an immutable `Int` or `Bool`. Locals are visible after their declaration in the enclosing block.

| Task | Forms |
| --- | --- |
| Integer arithmetic | `(+ a b)`, `(- a b)`, `(* a b)`, `(/ a b)`, `(mod a b)`. Division truncates toward zero, and `mod` gives the remainder. Overflow and zero divisors raise faults. |
| Compare and branch | `(< a b)`, `(<= a b)`, `(> a b)`, `(>= a b)` compare integers. `(= a b)` accepts two integers, booleans, or byte strings of the same type. Use `(not condition)` and `IF condition … ELSE … END IF`. Nest `IF` blocks to combine conditions that need short-circuit evaluation. |
| Traverse or search | `(size data)`, `(sum data)`, `(min data)`, `(max data)`, `(count data value)`, `(find data value)`. The last five forms take an optional final count to operate on a prefix. `sum` of an empty list is zero, `min` and `max` need an element, and `find` returns −1 when absent. |
| Sort local lists | `SORT data` orders an integer list. For records, use `SORT data BY field` with an integer field. `DOWN` requests descending order and `FIRST count` limits the sort to a prefix. |
| Construct and slice text | `(text number)` writes decimal digits, `(char byte)` makes one byte, `(join first second)` joins byte strings, and `(slice data start length)` copies a span of text or byte-valued elements. |
| Use private scratch bytes | Declare `SCRATCH n` after `YIELDS`, write with `STORE offset value`, read with `(load offset)`, and copy a span with `(slice start length)`. Scratch space belongs to the execution. |

`IF` evaluates one branch. `REPEAT count LIMIT n` accepts counts from zero through the declared positive bound, inclusive. For forward control flow, `GO TO label` or `WHEN condition GO TO label` targets a later `MARK label` in the same block and cannot skip a declaration. An entry finishes with `RETURN` on every path.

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

A `PURE ROUTINE` computes a single return expression from its arguments. The compiler expands calls in place and rejects recursion. Pass required data as arguments. The entry owns ports and scratch access. Pure routines with scalar parameters and results can declare `REQUIRES` and `ENSURES` conditions, with `result` available to a postcondition. The VM evaluates these conditions when called. A failed condition raises a fault.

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

## Limits and costs

`check` compiles a sheet and summarizes its target, indexed instruction count, compiler work, simulated RAM, and upper bound on execution work. Work units (`W`) are an accounting measure. Each executed instruction costs at least one W. Operations such as scans, large copies, and sorts can cost more. A source-level step may execute several instructions. A successful check leaves data-dependent conditions such as nonzero divisors to execution.

```sh
./voidic check examples/route.vic --profile manila
./voidic check examples/route.vic --profile reception
```

The Manila check estimates 4,156 bytes and at most 51 W, assuming 512 input values per port. Reception refuses that RAM estimate with `E_RAM`. Both station checks use maximum port lengths, so a Reception run with the short trip fixture can fit. Simulated station `run` and `debug` calculate admission using the supplied lengths, while the work estimate still accounts for declared loop bounds. The estimate counts VM bytes and work, independent of the host process's memory and elapsed time.

The CLI defaults to `standalone` for source. Station targets `manila`, `reception`, and `intake` use the compatibility bounds and add one-shot RAM and work admission. The VM enforces separate bounds for compilation, instructions, allocations, input, runtime work, and output. See the [profile definitions](ledger/meter.ts) for the available counters and stock values.

## Faults and the debugger

`run` succeeds with result lines on stdout. On a runtime fault, it returns status 1 with a diagnostic on stderr and no partial result lines on stdout. Use `debug` to see the source position, current locals, accumulated work, and any output emitted before the stop. `--break LINE` stops before the first executable statement reached at the chosen breakpoint. A breakpoint on a non-executable line moves forward to the next eligible line. `--steps N` advances by source-level stops from that breakpoint or from entry.

```sh
./voidic debug examples/route.vic --break 9 --steps 2 < examples/bad-trip.json
./voidic debug examples/route.vic < examples/bad-trip.json
```

The first command pauses before the `EMIT` on the second leg at line 9, with `row = 1`, 8 W charged, and `speed: 2` already emitted. The second runs until that statement faults with `E_ZERO_DIVISOR` at 11 W. The failing row's `minutes[1]` is zero. For an out-of-range index, `E_BOUNDS` identifies the array and attempted position. Input errors can instead point to a missing or invalid port at its declaration.

## Files and permissions

The CLI reads source and any library from explicit arguments. On `standalone`, `run` and `debug` can read the named `--input` file, and `run` can save a new report with `--save FILE`. Station jobs take data on stdin and send output to stdout. The CLI rejects desktop data file options for a station before touching those paths. Output paths must be new.

Programs can compute on their declared inputs, scratch, and locals and emit declared outputs. Station service declarations restrict the interface by checking reserved port and yield names. The standalone target treats those names as ordinary identifiers. The host supplies all input data and decides how to handle output. A `USING` declaration never opens files or enables network or device access.

## Build and replay a Voidtape

```sh
./voidic build examples/route.vic --profile manila --out route.vit
./voidic run route.vit < examples/trip.json
```

The replay prints the same two speeds and uses the embedded Manila target. A `Voidtape/1` file includes the source, any library, indexed VM instructions, target, and runtime requirements. `check`, `run`, and `debug` recompile the included source and compare the generated build before using the freshly compiled instructions. Rebuild from the source whenever it changes. If you pass `--profile` for a tape, it must match the tape's target.

Voidtape carries the executable program. Separate proof inputs and certificates have reserved names, `.vic.pf` and `.vic.cert`. See the [roadmap](ROADMAP.md) for their preview status.
