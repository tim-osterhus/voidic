# Voidic

Voidic (VOY-dik) compiles, runs and debugs Ledger Blocks sheets. The compiled instruction format is Voidtape. The v0.3.0 developer preview runs on the bounded VM and requires Node 24.15.0 or newer on `PATH`.

See the [language guide](LANGUAGE.md) and [development roadmap](ROADMAP.md). Voidic is distributed under the [Apache License 2.0](LICENSE).

## Get Voidic

Clone the preview tag with Git, then run the launcher directly from the checkout. Voidic ships TypeScript source for Node's native type stripping. Use the checkout or an extracted archive, since Node's type stripping does not support installing Voidic under `node_modules`.

```sh
git clone --branch v0.3.0 --depth 1 https://github.com/tim-osterhus/voidic.git
cd voidic
```

Run `./voidic --version` in a POSIX shell or `.\voidic.cmd --version` in PowerShell. Both print `voidic 0.3.0`. If using an archive, run the same commands from the extracted directory containing the launchers.

## Run a route analysis

From the same directory, run `examples/route.vic` to divide the distance of each leg in meters by its duration in minutes, using integer division. `examples/trip.json` supplies both named input arrays. Use equal-length arrays of up to eight entries for this sheet.

In a POSIX shell, run the shipped `./voidic` launcher.

```sh
./voidic check examples/route.vic --profile manila
./voidic run examples/route.vic --profile manila < examples/trip.json
./voidic run examples/route.vic --input examples/trip.json --save route-report.txt
./voidic debug examples/route.vic --break 9 --steps 2 < examples/bad-trip.json
./voidic debug examples/route.vic < examples/bad-trip.json
./voidic build examples/route.vic --out route.vit
./voidic run route.vit < examples/trip.json
```

In PowerShell, use the shipped `.\voidic.cmd` launcher.

```powershell
.\voidic.cmd check examples/route.vic --profile manila
Get-Content -Raw examples/trip.json | .\voidic.cmd run examples/route.vic --profile manila
.\voidic.cmd run examples/route.vic --input examples/trip.json --save route-report.txt
Get-Content -Raw examples/bad-trip.json | .\voidic.cmd debug examples/route.vic --break 9 --steps 2
Get-Content -Raw examples/bad-trip.json | .\voidic.cmd debug examples/route.vic
.\voidic.cmd build examples/route.vic --out route.vit
Get-Content -Raw examples/trip.json | .\voidic.cmd run route.vit
```

The Manila check reports a worst-case estimate of 51 W and 4,156 bytes of RAM, assuming 512 values per port. The successful runs print the following lines. The desktop `--save` command also writes them to a new `route-report.txt`.

```text
speed: 2
speed: 3
```

The first debug command stops at line 9 and advances by two source-level steps. Its next stop is line 9 on the second leg, with `row = 1`, 8 W charged and `speed: 2` already emitted. The next debug command runs without a breakpoint and reaches `E_ZERO_DIVISOR` at line 9 after 11 W, because `minutes[1]` is zero. Debug prints the source line, work count, locals and emitted output, with the fault diagnostic on stderr.

## Command reference

| Command | Behavior |
| --- | --- |
| `voidic check FILE` | Compile, validate and summarize the selected target without reading port data. |
| `voidic run FILE` | Execute and print the program's output. |
| `voidic debug FILE` | Inspect execution. `--break LINE` pauses at the first eligible one-based source line at or after `LINE`. `--steps N` advances by `N` source-level steps from that stop or from entry. With neither flag it runs to completion or a fault. |
| `voidic build FILE --out FILE.vit` | Compile source and create a new `.vit` Voidtape file. |

Use `--help` for all options and `--version` for the local version. All four commands accept `.vic` source, legacy `.void` source, and `--profile standalone|manila|reception|intake`. For an explicit library, use `--library FILE` with another `.vic` or `.void` source file. For example, the included legacy library sample can be checked with `./voidic check examples/summary.void --library examples/units.void`.

Source defaults to `standalone`. Manila, Reception and Intake are fictional stations. The simulator applies the bounded `backrooms` compatibility profile and each station's stock RAM and one-shot work limits. Devices, storage and scheduling are outside the simulation.

`check` and `build` estimate work assuming full-length input ports. Station `run` and `debug` use supplied input sizes to decide whether the job fits. On `standalone`, `check` and `build` can succeed with a warning when the worst-case estimate exceeds the VM's runtime work limit. The VM enforces that limit during execution.

For sheets with input ports, supply one UTF-8 JSON object of named arrays on stdin. Sheets without ports run without stdin. On the `standalone` target, `run` and `debug` accept `--input FILE` instead of stdin, and `run` accepts `--save FILE` for a new report. On a station, pipe the input and use stdout for the result. The CLI reports `E_PROFILE` if you request `--input` or `--save` on a station, before reading the data or creating a report. Each file or pipe read is capped at 8 MiB. The CLI only uses paths explicitly passed on the command line, and each output path must be new. A sheet has no filesystem access.

Exit status is `0` for success, `1` for a compilation, target, input validation or runtime refusal, and `2` for usage or I/O errors. Successful output and debug views go to stdout and error diagnostics go to stderr.

## Voidtape and reserved names

`run`, `check` and `debug` also accept `.vit` generated by `build`. A `Voidtape/1` build includes the source and any library, indexed instructions, target and runtime requirements. The CLI recompiles the included source for its target and compares the regenerated build before using its own compiler output. A build is tied to the exact Voidic version that produced it. Rebuild from source after upgrading Voidic or changing the source or library. Use the embedded target or pass a matching `--profile`. A conflicting profile produces `E_PROFILE`.

`.vic.pf` is reserved for a separate proof input, `.vic.cert` for an exported proof certificate and `voidic.toml` for a project manifest. This CLI supports source and Voidtape only. Proof commands, certificate export and project manifests are future work. Use `.txt` for saved reports.

## Use the Node API

From the package directory, run the API example and tests with Node's permission model.

```sh
node --permission --allow-fs-read=. examples/run.mjs
node --permission --allow-fs-read=. --test --test-isolation=none
```

The example runs the same route through the API. Inside the package, use `import { run } from "voidic"`.

For a separate Node host, create `host.mjs` in the parent directory of the `voidic/` clone so the file and the clone sit beside each other. Paste the four JavaScript blocks below into that file in order, then run `node host.mjs` from that parent directory. If you used a tarball, replace `./voidic/` in the imports with the extracted directory name, such as `./package/`.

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

`source` counts UTF-16 code units separately for the sheet and library. `compile` and `steps` count compiler and runtime work respectively. `scratch`, `slice`, `text` and `memory` use simulated bytes, where `memory` bounds the combined list, text and record allocation. `traceHead` and `traceTail` count rows retained from each end of the execution. These safeguards apply independently. For example, the compiler can exhaust its work allowance before a sheet reaches the source length limit. Encoded file sizes and station allowances are host settings. See [the limit definitions](ledger/meter.ts) for the other counters.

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

`openTape(source, inputs = {}, library = "", build?, profile = backrooms)` accepts the same source and ports and returns `{ tape }` or `{ error, line? }`. An optional `build(sheet, library)` supplies a trusted compiled `Program`. A tape exposes `view()`, `step()` and `run(breakpoints?)`. `run` accepts one-based sheet lines and pauses at statement starts. `checkpoint()` returns an in-memory function that restores independent copies of the paused state with the same profile. `worst` is the estimated runtime work for the supplied input sizes and `bytes` is the simulated footprint.

At the runtime work ceiling, if the next instruction cannot take its first step, the batch run reports the last admitted line and the debugger reports the first refused line. They charge the same work. Both point at the current instruction if its base step succeeds and it runs out of work during that instruction.

## Compile and execute separately

| Export | Use |
| --- | --- |
| `compile(source, meter?, library?)` | Produce an indexed `Program`. Invalid sheets throw `LedgerError`. |
| `createCompiler(profile = backrooms)` | Create an in-memory compiler with `compile`, `stats` and `graph` methods. Its compile method accepts the same arguments and preserves the metered charge on cache hits. |
| `copyInputs(program, find, hint)` | Validate and copy input arrays in program order. `find(name)` returns `{ values }` for a known port or `undefined` for a missing port. The missing-port diagnostic includes `hint`. |
| `runWithInputs(source, collect, library?, profile = backrooms)` | Run with host-defined port lookup. Use `copyInputs` in `collect(program)` to supply checked arrays. |
| `execute(program, values)` | Run a compiled program with arrays already validated and copied in program order. Return events, work steps, source line, trace and any fault. |
| `createTape(program, values)` | Open a compiled program for stepping with the same validated arrays. |
| `Meter`, `limits`, `LedgerError`, `report`, `print` | Inspect compiler charges and bounds, format diagnostic messages, or turn an event into an output line. |

Use programs produced by your own compiler instance or trusted build callback. `execute` and `createTape` expect trusted indexed instructions and caller-validated input arrays. Keep compiled programs, low-level machine state and checkpoints private to the host and in memory. Compile untrusted sheet text at the selected host profile before admitting it to execution.

The package includes separate compiler and machine modules at `ledger/compile.ts` and `ledger/machine.ts`. It also exports the `Limits`, `Profile`, `LedgerResult`, `PortData`, `TapeResult`, `Program`, `Row`, `Event`, `Run`, `Tape` and `TapeView` TypeScript types.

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
