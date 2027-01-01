# Voidic development roadmap

## Working in v0.3.0

The developer preview includes the Ledger Blocks language, a compiler and bounded VM, a source-level debugger, and a dependency-free CLI for Node. You can run and check a sheet, debug it with a breakpoint and source steps, or build a Voidtape and replay it. The CLI can simulate station resource limits, and the Node API lets a host choose limits and supply inputs. Start with the [quickstart](README.md) or [language guide](LANGUAGE.md).

The current model suits small jobs with explicit inputs, bounded loops, and fixed-size local storage. Pure routines return one expression and cannot recurse. Text is byte-based. Station profiles simulate RAM and work admission. The preview provides local CLI and Node workflows, with host I/O limited to the explicit arguments and streams documented in the guide.

## Development priorities

- Make routine definitions and calls easier to write and debug. Keep source locations and resource accounting visible as routine support grows.
- Expand collection and text support within explicit limits. Preserve predictable work and memory accounting as programs move beyond fixed local storage.
- Improve diagnostics, examples, and target documentation. The CLI currently operates on a single entry sheet and an optional explicit library. A project manifest (`voidic.toml`) is reserved for future tooling. A browser workbench is also a planned way to learn, run, and debug locally.
- Develop optional tools for testing, exploring, and checking proof claims. A proof needs an explicit property, assumptions, and a verifier. The `.vic.pf` extension is reserved for proof inputs and `.vic.cert` for certificates, separate from `.vic` source and `.vit` builds. This preview's `check` compiles and assesses the target, and `build` produces a Voidtape. `REQUIRES` and `ENSURES` are executable checks. Proof commands and certificate export remain planned.
