# Voidic roadmap

## Available in 0.5.0

The [developer preview](README.md) includes the Ledger Blocks compiler, bounded VM, source debugger and Node API. Start with a `PRINT` expression or write an explicit sheet with named input ports and typed outputs. The authoring session can display the shorthand in Full form and keep a running tape independent of edits. Scalar routines support call frames, executable contracts and debugger steps into and out of calls. `Fixed` provides arithmetic in thousandths.

The standalone target supports condition-controlled loops, recursive scalar routines, growable lists, byte text, integer maps and host-fed events. A Node host can schedule finite execution slices, drain output and restore paused jobs. The `backrooms` compatibility profile retains bounded loops, acyclic calls and fixed-capacity storage. The station presets add simulated RAM and work admission. See the [language guide](LANGUAGE.md).

The separate [proof preview](proof/README.md) generates and replays certificates for two pinned traces of one routine. Its scope is the published claim, the supplied rule set and those traces. `voidic check` assesses the selected target, `voidic build` creates a Voidtape, and routine contracts are runtime checks.

## Development priorities

- Keep work estimates, live memory accounting and source locations visible as the language and diagnostics evolve.
- Evaluate arithmetic, collection and text forms against the needs of both targets, including cross-target behavior and resource costs.
- Improve examples and explore authoring workflows around the session API. The CLI currently works with a single entry sheet and an optional explicit library. `voidic.toml` remains a reserved name.
- Explore what additional proof claims would require in terms of explicit assumptions, checkable rules and independently replayable certificates.

The [changelog](CHANGELOG.md) summarizes changes since the [v0.3.0 developer preview](https://github.com/tim-osterhus/voidic/releases/tag/v0.3.0).
