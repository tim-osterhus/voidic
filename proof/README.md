# Replay a support proof

Voidic 0.5.0 includes a proof producer and checker for two fixed implementations of `Check.run`. The [producer](produce.vic) and the independently written [checker](check.vic) run as bounded guests in the Voidic VM. The host accepts a certificate when the checker halts normally and emits exactly `valid 1`.

## Produce and verify a certificate

Use **Node.js 24.15.0 exactly**. From the release checkout or extracted package root, create a certificate in a fresh temporary directory and then verify it against the original source, claim, and rule environment.

```sh
scratch=$(mktemp -d)
example=proof/examples/original
node proof/run.mjs prove --source "$example.vic" --claim "$example.claim" \
  --env proof/examples/rules.env --proof "$example.vic.pf" --out "$scratch/original.vic.cert" &&
node proof/run.mjs verify --source "$example.vic" --claim "$example.claim" \
  --env proof/examples/rules.env --cert "$scratch/original.vic.cert"
```

The same example in Windows PowerShell uses the system temporary directory.

```powershell
$scratch = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch -ErrorAction Stop | Out-Null
$example = 'proof/examples/original'
node proof/run.mjs prove --source "$example.vic" --claim "$example.claim" --env proof/examples/rules.env --proof "$example.vic.pf" --out "$scratch/original.vic.cert"
if ($LASTEXITCODE -ne 0) { throw 'Proof production failed' }
node proof/run.mjs verify --source "$example.vic" --claim "$example.claim" --env proof/examples/rules.env --cert "$scratch/original.vic.cert"
```

Both commands print a JSON report with `status` set to `verified`, `scope` set to `support-kernel/1`, SHA-256 bindings, and compiler and runtime work. A refusal prints JSON with the failing `stage` and `reason` to standard error and exits with code 1. `prove` creates the 160-byte `.vic.cert` file only after replay succeeds. It refuses an existing output path. `verify` reads the certificate and performs a fresh replay with no output file. It can run with `produce.vic` and the `.vic.pf` file absent.

Use trusted local regular files and select the source, claim, and rule environment independently of the certificate. Keep the input text in ASCII with LF line endings. To run the commands from another directory, pass paths to the same `proof/run.mjs` and input files. Use the generated certificate for replay or remove the scratch directory when finished.

## Supported variants and tactics

| Variant | Exact source and statement | Example sidecar | Product, sum, and quotient caps |
| --- | --- | --- | --- |
| `TF` | [original.vic](examples/original.vic), [original.claim](examples/original.claim) | [`ARITHMETIC`](examples/original.vic.pf) | `10000, 10050, 100` |
| `FT` | [commuted.vic](examples/commuted.vic), [commuted.claim](examples/commuted.claim) | [`AUTO`](examples/commuted.vic.pf) | `10100, 10150, 101` |

Both sources declare `Score.support/1` and `Check.run/1`. The source variants multiply the same inputs in opposite register order. The proof command checks the source digest before compiling with the `backrooms` profile. The [reader](reader.mjs) checks the compiled metadata and transcribes the actual constants and instruction rows. The checker requires the source, claim, and certificate for the same trace. To try `FT`, use the three commuted inputs and a fresh output file such as `commuted.vic.cert`.

Each claim permits arbitrary integer lists after the first trust and fresh values `t` and `f`. If `t` and `f` are in `[0, 100]` and the requested budget is at least 7 W, the modeled run halts at PC 6 after 7 W. It has registers `[t, f, t*f, t*f+50, r]` and emits one `support(r)` event. The last three register values fit signed Int32, `0 <= r <= min(t, f)`, and `-50 <= t*f - 100*r < 50`. The runtime's stock `backrooms` profile admits up to 512 signed 32-bit values per `Port<Int>`.

The sidecar has a fixed grammar with two editable slots. `INVARIANT product_bound` accepts a canonical decimal cap from `10000` through `2147483597`, inclusive. Its final tactic accepts `ARITHMETIC` or `AUTO`. Both tactics use the same bounded solver to check the proposed invariant and find the least sum and quotient caps. For example, a product cap of `10001` yields caps `10051` and `100`. Save an edited sidecar as a separate ASCII LF file and give `prove` a fresh output path.

## Certificate and trust boundary

The binary format `vr6-support-i32le-v1` contains 40 signed 32-bit little-endian words. The header and seven instruction records bind the actual compiled trace. The last two records carry three arithmetic caps and the inclusive residual window `[-50, 49]` with divisor `100`. The [fixed environment](examples/rules.env) specifies `Trace`, `Bounds`, and `Window`, truncating division, a modeled budget clamp of `262144` W, and an empty axiom list. Replay accepts slack in the caps when all rule checks pass.

This developer-preview checker covers the two exact source variants and their stated hypotheses. Replay depends on the correspondence between the model and the pinned compiler, reader, VM, and checker. The command and local Node installation are trusted. [Pins](pins.json) identify the runtime modules, reader, producer, checker, and two supported sources by SHA-256. The report binds the actual source, claim, environment, and certificate together for the replay. Production reports also identify the producer and sidecar.

## Rule and model provenance

These SHA-256 digests identify model and proof inputs reviewed in a development cross-check with Lean 4.37.1. The model soundness results allow `propext`, `Classical.choice`, and `Quot.sound`. The concrete certificate decisions have empty axiom lists. The release proof commands require only the included package files and Node.

| Role or semantic ID | SHA-256 |
| --- | --- |
| Released `rules.env` bytes | `6a1ef0ded398184f8dbcec5e593ab6a7bf84488d290b4daf6ad1dedcfcbd69b8` |
| `ledger-indexed/1`, `g24-ledger/1`, `ledger-work/1` semantics | `a97aa1fb45c03b0f05f3ee5f5bf197b7a54b54c3283832e5c428f1d37459af85` |
| `Score.support/1` arithmetic contract | `22b218c09435a11f6782c457b3fbc56ef751f4385768593e38e53318f1f4a484` |
| Lean `Check.run/1` model and original support theorem | `624fcdb6c22ad59c90f241f4bbde7f2944ce25f8e61f685915fa83a16cab4ea5` |
| Lean `TF` claim | `68fab7be450be07abdfde4f13bf30f7dfafe4198a4ec54a749e1c876d7d24320` |
| Lean compact `Trace`, `Bounds`, and `Window` rules and `TF` soundness | `cf4a2b4ef4418e049ee7452306974ab485ca3fab9ce37d84a3e5ef575bb79fee` |
| Lean `FT` soundness and support theorem | `57f1c8a92caf3a378723d943df072998e6139d3f70ae72dde704dbe5d12d3dd7` |

Run the [portable tests](../test/proof.test.mjs) from the package root with `node --permission --allow-fs-read=. --test --test-isolation=none`. Use Node 24.15.0 to include the proof tests.
