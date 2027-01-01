## v0.5.0

Voidic 0.5.0 is a GitHub developer preview for the Ledger Blocks language. It includes the compiler, bounded virtual machine, source debugger, Node API and a proof preview for two pinned traces of a support-scoring routine. The release is distributed under the Apache License 2.0.

### Language and debugger

- Start a sheet with a single `PRINT` expression. Use the portable authoring session to switch between Simple and Full views, keep draft history and debug an active tape while editing.
- Define scalar routines with local variables, branches, loops and their own call frames. `REQUIRES` and `ENSURES` check preconditions and postconditions at runtime. Debugger steps can enter and exit calls and show locations in the sheet and its library.
- Use `Fixed` for signed arithmetic in thousandths. Multiplication and division round to the nearest thousandth with ties away from zero. The scoring examples share one library between two entry sheets.

### Standalone execution

- Write `WHILE` loops and recursive framed routines. Grow `List`, byte `Text` and integer `Map` buffers within VM work and memory limits.
- Feed `RECEIVE` from a Node host, run finite slices, drain output and resume from in-memory checkpoints. The host controls input and decides when execution continues.
- Manila, Reception and Intake still use the `backrooms` compatibility profile, with bounded loops, acyclic calls, fixed-capacity storage and simulated station limits.

### Proof preview

- Generate a `.vic.cert` binary from the included `.vic`, `.vic.pf`, claim and rule environment, then replay it against the supplied source, claim and environment. The Voidic checker runs in the VM and can replay without the producer. The scope is the two admitted program traces and the published support property. [Proof walkthrough](https://github.com/tim-osterhus/voidic/blob/v0.5.0/proof/README.md)

### Run and upgrade

The language CLI and API require Node.js 24.15.0 or newer. The proof tool requires exactly Node.js 24.15.0. Run from the tagged checkout or release archive using the bundled launchers. [Quickstart](https://github.com/tim-osterhus/voidic/blob/v0.5.0/README.md#quickstart)

Rebuild older `.vit` files from `.vic` or legacy `.void` source with 0.5.0. Pass the original library and target when building. Voidtape replay binds the exact runtime version and checks the saved build against a fresh compilation. [Upgrade notes](https://github.com/tim-osterhus/voidic/blob/v0.5.0/README.md#upgrade-from-v030) · [Previous v0.3.0 preview](https://github.com/tim-osterhus/voidic/releases/tag/v0.3.0)
