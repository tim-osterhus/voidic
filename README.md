# Voidic

Voidic (VOY-dik) is a language for programs with explicit inputs, labeled outputs and metered execution. It compiles Ledger Blocks sheets to indexed instructions, then runs and debugs them on a bounded virtual machine (VM). Voidtape is the compiled file format.

Version 0.5.0 is a developer preview distributed on GitHub under the [Apache License 2.0](LICENSE). Read the [language guide](LANGUAGE.md), [proof preview](proof/README.md), [changelog](CHANGELOG.md) or [roadmap](ROADMAP.md).

## Quickstart

The language CLI and Node API require Node.js **24.15.0 or newer**. Put `node` on `PATH` to use the launchers. The separate proof tool requires **exactly Node.js 24.15.0**.

Clone the `v0.5.0` tag or extract the [GitHub release archive](https://github.com/tim-osterhus/voidic/releases/tag/v0.5.0) and enter the directory containing `voidic` and `voidic.cmd`. The examples start in that directory. Voidic has no third-party dependencies and uses Node's built-in TypeScript stripping, which requires keeping the package outside `node_modules`.

```sh
git clone --branch v0.5.0 --depth 1 https://github.com/tim-osterhus/voidic.git
cd voidic
```

Run [a route sheet](examples/route.vic) that divides each leg's distance in meters by its duration in minutes. [The trip data](examples/trip.json) supplies two named input arrays. Use equal-length arrays of up to eight entries for this sheet.

In a POSIX shell, use `./voidic`.

```sh
./voidic --version
./voidic run examples/route.vic --input examples/trip.json
```

In PowerShell, use `.\voidic.cmd`.

```powershell
.\voidic.cmd --version
.\voidic.cmd run examples/route.vic --input examples/trip.json
```

Both print `voidic 0.5.0` followed by the two result lines.

```text
speed: 2
speed: 3
```

Use `node bin/voidic.mjs` in place of either launcher if needed. From another working directory, pass the absolute path to `bin/voidic.mjs` and to any source, library or data files that live in the release directory. Relative input and output paths resolve against your working directory.

The language guide walks through [your first line and a shared scoring routine](LANGUAGE.md#from-a-first-line-to-a-scoring-rule), [a debug session](LANGUAGE.md#faults-and-the-debugger) and [building and replaying a Voidtape](LANGUAGE.md#build-and-replay-a-voidtape).

## Run standalone examples

Run these commands from the package directory on either shell. The examples use the standalone target, which supports condition-controlled loops, recursive scalar routines, growable buffers and host events. The same compiler rejects these forms on the Backrooms targets.

```sh
node --permission --allow-fs-read=. bin/voidic.mjs run examples/tape.vic
node --permission --allow-fs-read=. bin/voidic.mjs run examples/depth.vic
node --permission --allow-fs-read=. examples/jobs.mjs
```

The tape example simulates a Turing machine with two growable stacks and prints `result: 49152` and `moves: 31`. The recursion example sums 1 through 80 in 81 live routine frames and prints `triangle: 3240`. The host example supplies three events to a waiting sheet, pauses it, then drains identical results from the original and a checkpoint restore. It sends one final event to let the restored sheet finish. See the [language guide](LANGUAGE.md#standalone-control-and-storage).

## Try the proof preview

The separate `proof/run.mjs` command produces and replays certificates for two pinned variants of a support-scoring routine. Both the producer and the independent checker run as Voidic sheets in the VM. The release ships text inputs to generate certificates locally. See the [proof walkthrough](proof/README.md) for the exact Node version, commands, supported claim and trust boundary.

## Command reference

| Command | Behavior |
| --- | --- |
| `voidic check FILE` | Compile, validate and summarize the selected target without reading port data. |
| `voidic run FILE` | Execute and print the program's output. |
| `voidic debug FILE` | Inspect execution. `--break LINE` sets a one-based sheet breakpoint on the first eligible line at or after `LINE`. `--steps N` advances by `N` source-level steps, stepping over calls. `--step-in N` steps into calls and can be followed by `--step-out N`. Stepping starts at the breakpoint or entry. Without debugger options the sheet runs until it finishes, faults or waits for a host event. |
| `voidic build FILE --out FILE.vit` | Compile source and create a new `.vit` Voidtape file. |

Use `--help` for all options and `--version` for the local version. All four commands accept `.vic` source, legacy `.void` source, and `--profile standalone|manila|reception|intake`. For an explicit library, use `--library FILE` with another `.vic` or `.void` source file. For example, the included legacy library sample can be checked with `./voidic check examples/summary.void --library examples/units.void`.

Step counts are nonnegative. You can use `--step-out N` on its own or after `--step-in N`. For step-over behavior, use `--steps` without either frame option. A step sequence shares one runtime work budget and ends early on completion, a fault or a wait.

Source defaults to `standalone`. Manila, Reception and Intake are fictional stations. The simulator applies the bounded `backrooms` compatibility profile and each station's stock RAM and one-shot work limits. Devices, storage and scheduling are outside the simulation.

`check` and `build` estimate work assuming full-length input ports. Station `run` and `debug` use supplied input sizes to decide whether the job fits. On `standalone`, `check` and `build` can succeed with a warning when a finite estimate exceeds the VM's runtime work limit. For a dynamic program they report **unknown work**, initial simulated RAM and the ceiling on live guest bytes during execution. The VM enforces its work and allocation limits while running. `debug` shows live and peak guest bytes for a dynamic program.

For sheets with input ports, supply one UTF-8 JSON object of named arrays on stdin. Sheets without ports run without stdin. On the `standalone` target, `run` and `debug` accept `--input FILE` instead of stdin, and `run` accepts `--save FILE` for a new report. On a station, pipe the input and use stdout for the result. The CLI reports `E_PROFILE` if you request `--input` or `--save` on a station, before reading the data or creating a report. Each file or pipe read is capped at 8 MiB. The CLI only uses paths explicitly passed on the command line, and each output path must be new. A sheet has no filesystem access.

Exit status is `0` for success, `1` for a compilation, target, input validation or runtime refusal, and `2` for usage or I/O errors. Successful output and debug views go to stdout and error diagnostics go to stderr.

`RECEIVE` takes events from a portable host. CLI stdin supplies the declared port arrays. If a CLI run reaches `RECEIVE`, it exits with `E_INPUT_REQUIRED` and no report. Debug displays the waiting state and exits with the same diagnostic. Use the portable tape API for streaming and renewed work slices.

## Upgrade from v0.3.0

Keep your `.vic` or legacy `.void` source and any explicit library. Build a fresh `.vit` with 0.5.0, passing the original `--profile` and `--library` if applicable. For example, use `node bin/voidic.mjs build examples/route.vic --profile manila --out route-0.5.0.vit`. `check`, `run` and `debug` require a tape built by the same runtime version. A tape whose build differs from a fresh compilation returns `E_VOIDTAPE`, even when the file still uses `Voidtape/1`. Use the [v0.3.0 preview](https://github.com/tim-osterhus/voidic/releases/tag/v0.3.0) with existing v0.3.0 tapes if you need to replay them before rebuilding.

The [Voidtape guide](LANGUAGE.md#build-and-replay-a-voidtape) explains replay and embedded source. Use `.txt` for saved reports. The proof tool reads `.vic.pf` proof inputs and produces `.vic.cert` certificates. The `voidic.toml` name is reserved for a project manifest.

## Use the Node API

From the package directory, run the API example and tests with Node's permission model.

```sh
node --permission --allow-fs-read=. examples/run.mjs
node --permission --allow-fs-read=. --test --test-isolation=none
```

The example runs the same route through the API. Inside the package, use `import { run } from "voidic"`.

For a separate Node host, create `host.mjs` beside the directory containing the package. Paste the first JavaScript block below into that file, then run `node host.mjs` from that parent directory. To try the later blocks that use `sheet`, `profile` or `debug`, append the examples in order. The imports assume the package directory is named `voidic`. Replace `./voidic/` with the actual directory name, such as `./package/` for an extracted tarball.

For a TypeScript host, use `noEmit` and `allowImportingTsExtensions`. Include `DOM` in the host's library configuration or provide equivalent host typings for `structuredClone`.

```js
import { run } from "./voidic/index.ts";

const sheet = `UNIT Totals VERSION 1
EXPORT summarize
ENTRY ROUTINE summarize(samples: Port<Int>)
  EFFECTS LOCAL USING NONE
  YIELDS total: Int
  EMIT total (sum samples)
  RETURN
END ROUTINE
END UNIT Totals`;

const result = run(sheet, { samples: [3, 4, 5] });
console.log(result.lines.join("\n")); // total: 12
```

`run(source, inputs = {}, library = "", profile = backrooms)` returns `{ ok, lines, work, trace, line? }`. Supply an object of named number arrays. Port names are matched case-insensitively. If two keys differ only by case, the last one wins, as in legacy sheets. Only declared ports are validated and copied. `Port<Int>` accepts signed 32-bit integers and `Port<Byte>` accepts integers from 0 to 255. The profile's `input` limit is a count of values per port. Pass optional library source as the third argument.

`work` adds compiler and runtime work units (W). On a refusal or fault, `lines` includes a diagnostic. A sheet diagnostic may include a one-based `line` field. A compile-time library diagnostic gives the library location in its message and omits the sheet `line`. A runtime fault in an inlined library routine gives the library line in the message and the calling sheet line in `line`.

## Choose a limit profile

`backrooms` is the default API profile and provides the compatibility bounds for synchronous sheets. Its stock values are the maximums for that target in version 1. `standalone` defaults to four times each `backrooms` stock value except for `depth`, which keeps the stock nesting limit to protect the recursive compiler. Those standalone defaults are also the maximums for that target.

Inspect the current values directly. The original `limits` export is `backrooms.limits`.

```js
import { backrooms, standalone } from "./voidic/index.ts";

console.table({ backrooms: backrooms.limits, standalone: standalone.limits });
```

`source` counts UTF-16 code units separately for the sheet and library. `compile` and `steps` count compiler and runtime work respectively. The `scratch`, `slice`, `text` and `memory` limits use simulated bytes. For framed programs, allocation accounts for initial data images and storage on the peak live call path. `traceHead` and `traceTail` count rows retained from each end of the execution. These safeguards apply independently. For example, the compiler can exhaust its work allowance before a sheet reaches the source length limit. Encoded file sizes and station allowances are host settings. See [the limit definitions](ledger/meter.ts) for the other counters.

`createProfile(target, overrides?)` returns a frozen profile. Choose `"backrooms"` or `"standalone"` and supply positive integer overrides up to the selected target's maximum for each limit. A host sets a profile before compilation. For the `sheet` above, this standalone host accepts at most three readings per port and uses the same profile for batch runs and the debugger.

```js
import { createCompiler, createProfile, openTape } from "./voidic/index.ts";

const profile = createProfile("standalone", { input: 3 });
const compiler = createCompiler(profile);
const inputs = { samples: [3, 4, 5] };
const limited = run(sheet, inputs, "", profile);
console.log(limited.lines[0]); // total: 12

const debug = openTape(sheet, inputs, "",
  (source, library) => compiler.compile(source, undefined, library), profile);
if ("tape" in debug) console.log(debug.tape.run().output[0]); // total: 12
```

Use `new Meter(profile)` to select the profile with `compile` or to inspect charges from a cached compiler. Pass the same profile instance to a cached compiler and its meter. A debugger build callback must return a program compiled with the debugger's profile instance. A nondefault `Program` carries that instance in memory. Legacy default programs retain their plain data shape.

`version` is an output of profile creation. To save or transfer a sheet with its settings, keep the source, profile version, target and overrides. When loading, the host checks the saved version, passes the target and overrides to `createProfile` for validation, and compiles the source with the resulting profile. The public APIs require an actual profile instance even when the host has a serialized or cloned copy.

## Declare entry services

With the `backrooms` profile, add `USING` after `EFFECTS LOCAL` or `EFFECTS LOCAL CHECKPOINTABLE` to opt into the compiler's service checks. Use `USING NONE` to declare no services or list distinct service names separated by commas, as in `USING SENSORS, NETWORK`. The compiler checks all declared entry ports and `YIELDS` tags, including unused ones. A missing service produces `E_EFFECT` at a port or yield that requires it. Omitting `USING` skips this declaration check for legacy sheets.

| Service | Input ports | Output tags |
| --- | --- | --- |
| `CLOCK` | `clock` | |
| `DISK` | `read_*`, `disk_*`, `chunk_*` | `write_*`, `copy_*` |
| `SENSORS` | `event`, `station`, `device`, `trust`, `fresh`, `distance`, `ticks`, `signal` | `probe` |
| `NETWORK` | `board`, `readings` | `send`, `alarm`, `probe` |
| `SCHEDULER` | `timer`, `carry` | `carry` |

Name matching is case-insensitive. The `*` entries match any valid name beginning with that prefix. Other names require no service. A `probe` yield requires both `SENSORS` and `NETWORK`. Renaming `samples` to `readings` in the example produces `readings needs NETWORK` with `USING NONE`.

Standalone accepts the same declaration syntax and service names and treats port and yield names as ordinary identifiers. These declarations are static. The package computes with host-supplied inputs and returns output events or formatted lines. Device access, authorization and handling of output events belong to the host.

## Inspect execution

`openTape(source, inputs = {}, library = "", build?, profile = backrooms, jobOverrides?)` accepts the same source and ports and returns `{ tape }` or `{ error, line? }`. An optional `build(sheet, library)` supplies a trusted compiled `Program`. Use `view()` to inspect the stop, `step()` to advance over any calls on the statement, `stepIn()` to advance to the next statement even inside a callee, or `stepOut()` to run until the caller resumes. At entry, stepping out runs until completion, a fault or a wait.

On `DebugTape`, `step(count?)`, `stepIn(count?)` and `stepOut(count?)` repeat their respective command up to `count` times. The count is a nonnegative safe integer and defaults to one. Zero returns the current view without advancing. A counted command stops on completion, a fault or a wait and shares the tape's current work allowance.

`run(breakpoints?)` pauses at statement starts. Use a one-based sheet line or `{ line: N, library: true }` for a library line. A framed pause or fault reports a `stack` in caller-to-callee order. `checkpoint()` returns an in-memory function that restores independent copies of registers, locals, pending loops, call frames and output with the same profile. Call `.release()` on the restore function when you finish with the snapshot. `worst` is the estimated runtime work for the supplied input sizes and `bytes` is the simulated footprint. Dynamic jobs report `Infinity` for `worst` and an initial footprint for `bytes`.

At the runtime work ceiling, both batch and debugger runs charge the same work. In a framed program both report the instruction that ran out of work. For a legacy sheet, if the next instruction cannot take its first step, batch reports the last admitted line and the debugger reports the first refused line. Both point at the current instruction if its base step succeeds and it runs out of work during that instruction.

Use `createSession(options?)` to manage an editable draft, layout, undo and redo, permissions and an active tape together. The session accepts the same profiles and keeps the host's service permissions fixed for its lifetime. See the [session walkthrough](LANGUAGE.md#edit-and-debug-in-a-session).

## Host a dynamic standalone job

Open the sheet with the `standalone` profile. For a tape with `worst === Infinity`, `slice(maxRows, incoming?)` runs up to `maxRows` indexed rows and up to one profile runtime work allowance. Choose a positive integer at most `profile.limits.steps`. `incoming` is an optional array of signed `Int` events. Each `RECEIVE` consumes one event in arrival order. The returned `TapeView.status` is `suspended`, `waiting`, `done` or `fault`. Schedule another slice while suspended, wait for host input while waiting, or stop scheduling to pause the job. Call `drain()` to retrieve independent output events and clear their queue. `print(event)` formats an event into a line.

Input and output share the `events` quota. A nonempty input batch must leave one slot free for output, unless the next indexed row is `RECEIVE` and immediately consumes an input. If the batch exceeds the available slots or contains an invalid value, `slice()` rejects it before enqueuing any of it.

If a slice tries to emit when the profile's output queue or shared event quota is full, the tape suspends before committing the row when there is queued output to drain. Call `drain()` before retrying with another slice. An output refusal with an empty output queue faults. An emission that exceeds either limit during ordinary `run` or stepping faults.

Ordinary `run` and step calls on the tape share one remaining work budget. A checkpoint saves that remaining budget. An explicit `slice()` starts with a fresh work allowance and leaves a fresh allowance for subsequent ordinary debugger calls. `view.steps` remains cumulative. If a row cannot fit in a partially spent slice, the tape can suspend before that row. A row that cannot fit in a fresh allowance faults. The host decides how many slices to run.

Use `jobLimits()` to inspect the frozen defaults or `jobLimits({ frames: 128, events: 64 })` to validate host overrides. Supply a plain object of known limit names with integer values from zero through each limit's default. Unknown keys, accessors and out-of-range values throw. Supply a partial override object as the final `openTape`, `createTape` or `execute` argument, or as `createSession({ jobLimits: … })`. The APIs validate overrides for bounded programs too. Job quotas govern dynamic programs.

| Limit | Accounts for |
| --- | --- |
| `memory` | Live mutable guest bytes, capped further by `profile.limits.memory`. |
| `frames` | Live routine calls, independently of source nesting depth. |
| `metadata` | Indexed descriptors and live bookkeeping such as frames, loop counters and text-build marks. |
| `events` | Combined pending input and output event count. |
| `checkpoints`, `checkpointBytes` | Retained snapshot count and accounted bytes shared by restores from the same tape. |
| `history` | Retained checkpoint records, including their cursor, frames and queued events. In batch `execute`, it bounds retained trace lines alongside the profile's head and tail limits. |

`stats()` reports live, peak and buffer guest bytes, current and peak call depth, descriptor and queue counts and retained checkpoint counts, bytes and records. The guest peak includes temporary buffer overlap during growth. `POP` and `REMOVE` retain allocation for reuse. `RELEASE` and routine return reduce live allocation. Snapshot bytes have their own quota. Guest counts measure VM accounting. To measure host process memory or retained heap, use host instrumentation.

Dynamic checkpoints also copy buffers and pending input. Call `restore()` on the function returned by `checkpoint()` to create an independent tape, then `restore.release()` when you have finished creating copies. Released snapshots return their quota and existing restored tapes remain usable. Keep low-level inputs and snapshots in trusted host code. For a runnable host, see `examples/jobs.mjs`.

## Compile and execute separately

| Export | Use |
| --- | --- |
| `compile(source, meter?, library?)` | Produce an indexed `Program`. Invalid sheets throw `LedgerError`. |
| `createCompiler(profile = backrooms)` | Create an in-memory compiler with `compile`, `stats` and `graph` methods. Its compile method accepts the same arguments and preserves the metered charge on cache hits. |
| `copyInputs(program, find, hint)` | Validate and copy input arrays in program order. `find(name)` returns `{ values }` for a known port or `undefined` for a missing port. The missing-port diagnostic includes `hint`. |
| `runWithInputs(source, collect, library?, profile = backrooms)` | Run with host-defined port lookup. Use `copyInputs` in `collect(program)` to supply checked arrays. |
| `execute(program, values, jobOverrides?)` | Run a compiled program with arrays already validated and copied in program order. Return events, work steps, source line, trace and any fault. |
| `createTape(program, values, jobOverrides?)` | Open a compiled program for stepping with the same validated arrays. |
| `Meter`, `limits`, `LedgerError`, `report`, `print` | Inspect compiler charges and bounds, format diagnostic messages, or turn an event into an output line. |

Use programs produced by your own compiler instance or trusted build callback. `execute` and `createTape` expect trusted indexed instructions and caller-validated input arrays. Keep compiled programs, low-level machine state and checkpoints private to the host and in memory. Compile untrusted sheet text at the selected host profile before admitting it to execution.

The package includes separate compiler and machine modules at `ledger/compile.ts` and `ledger/machine.ts`. It also exports the `Limits`, `Profile`, `LedgerResult`, `PortData`, `TapeResult`, `Program`, `Row`, `Event`, `Run`, `Tape`, `TapeView`, `DebugTape`, `BufferKind`, `JobLimits`, `JobStats` and `Checkpoint` TypeScript types.

## Apply station allowances

Use the `voidic/stations` subpath inside the package or the relative import below in an external host. `stationLimits` provides the default Reception, Intake and Manila settings. `createStationLimits({ stock, diskBytes, background })` creates a frozen versioned set of host settings with optional overrides. `stock` takes partial per-station `ram`, `budget` and `storage` settings. `ram`, `storage` and `diskBytes` are byte capacities. Count encoded UTF-8 bytes when applying file storage limits. `budget` and `background` are runtime work allowances.

`stationCapacity(site, card?, rules = stationLimits)` applies the selected card to the stock values. The Reception card adds RAM and the Intake card multiplies the work allowance. Manila has no card slot. `jobBudget(budget, isBackground, rules = stationLimits)` returns the full station budget for a one-shot job and the lesser of that budget and the configured background cap for a background job. Hosts can lower the background cap from `stationLimits.background`.

The VM enforces the selected profile's `steps` limit during execution. Before admitting or resuming a station job, the host checks that the tape fits in station RAM and that its estimated work fits the lesser of the job allowance and `profile.limits.steps`. A scheduler with its own work allowance, such as `rules.alarm`, applies the same minimum to that allowance. The host controls file storage, job scheduling and device behavior.

```js
import { jobBudget, stationCapacity } from "./voidic/stations.ts";

const { ram, budget } = stationCapacity("reception");
const steps = Math.min(jobBudget(budget, true), profile.limits.steps);
const canRunInBackground = "tape" in debug &&
  debug.tape.bytes <= ram && debug.tape.worst <= steps;
console.log(canRunInBackground); // true
```
