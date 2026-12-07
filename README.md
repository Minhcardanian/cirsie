# Cirsie · ZKIR Explorer for VS Code

![Cirsie logo](extension/logo.png)

Cirsie inspects and compares Midnight circuit artifacts locally: in VS Code, a terminal or an AI agent.

**ZKIR** (zero-knowledge intermediate representation) is what the Compact compiler emits for each circuit: `contract.compact → compact compile → build/zkir/<circuit>.zkir`. Cirsie decodes ZKIR 2.0, 3.0, 3.1 and 3.2 and shows how values flow between instructions. [ZKIR reference](https://github.com/midnightntwrk/midnight-zkir#readme)

- **Trace a value** from an instruction to its producers and consumers.
- **Compare two builds** by opcode counts, changed instructions, signatures and circuit size.
- **Lint** for inputs, witnesses and results that never reach a constraint.

Cirsie is a structural tool. It does not verify proofs, check semantic equivalence or estimate proving time or memory. It reports circuit size only when the compiler wrote a verifier key.

## Install

Requires desktop VS Code and Node.js 22.

```sh
git clone https://github.com/Minhcardanian/cirsie.git && cd cirsie
npm ci
npm run package -- --out ./cirsie.vsix
```

Run **Extensions: Install from VSIX…** and pick `cirsie.vsix`. In a Remote WSL window, install it on the WSL side.

## Quick start

1. **ZKIR Explorer: Load Example Baseline**, select **#0 add**, and follow its consumer **#2 impact**.
2. **ZKIR Explorer: Compare with Candidate** → `public/examples/changed.zkir`. The report shows **4 → 5 instructions** and **`mul` 0 → 1**.
3. **ZKIR Explorer: Load Complex Example** opens a 22-instruction circuit with branching data flow.

To inspect your own contract, install the [Compact toolchain](https://docs.midnight.network/getting-started/installation) and compile:

```sh
compact update 0.37.0 --no-set-default
compact compile +0.37.0 --skip-zk path/to/contract.compact ./build
```

Then **ZKIR Explorer: Open Baseline** → `build/zkir/<circuit>.zkir`. Omit `--skip-zk` to also generate keys and get the circuit size.

## In the editor

- **Navigate.** The dependency view virtualizes long circuits. Arrow keys browse and Enter opens. **Go to Instruction #N**, the instruction-number box or `#224` in search jump directly. Filter by opcode, decode state or lint. Each trace lane pages 40 neighbors at a time.
- **Compare.** The **Candidate** node lists diagnostics and **Changes**. Selecting a change opens it on its side. Switch sides in the view or with **Switch Baseline and Candidate**. **Clear Candidate** ends the comparison.
- **Reload.** When either artifact, its verifier key or `.cirsie.json` changes on disk, Cirsie reloads both and refreshes the comparison. Set `zkirExplorer.autoReload` to `false` to reload manually with **Reload Artifacts**.
- **Export.** **Export Analysis JSON** and **Export Comparison Markdown** export the artifacts that were loaded when you ran the command.
- **Source.** Lint findings appear in the Problems panel and under **Lint**. In a `.zkir` file, hover shows an identifier's definer and readers, and **Go to Definition** jumps to the definer.

### Open a finding in Compact source

The compiler records no ZKIR-to-source ranges, so Cirsie matches by name: an exported circuit, then a parameter, local binding or unique witness call. Every jump is labelled *approximate*. The Problems panel keeps the exact ZKIR location. The search reads up to 40 `.compact` files of 256 KiB each in the workspace folder. Try it from this clone:

```sh
compact compile +0.37.0 --skip-zk tests/corpus/seeded/arithmetic.compact ./build
```

Open `build/zkir/sumTerms.zkir`, expand **Lint**, and select the unused `%second.1`. **Approximate Compact source** opens `second` on line 15 of `arithmetic.compact`. **Explain a Lint Finding** shows that no instruction reads it.

## Lint

A *sink* binds values into the proof: a constraint, an assertion, an `impact` or an output. Cirsie walks back from every sink and reports what it never reaches.

| Finding | Severity | Meaning |
| --- | --- | --- |
| `unused_input` | warning | A circuit input is never read. |
| `unconstrained_input` | warning | An input is read but never reaches a sink. |
| `unconstrained_witness` | warning | A `private_input` never reaches a sink. |
| `no_effect` | note | A result is read, but none of its readers reaches a sink. |
| `unused_result` | note | A result is never read. |

Findings are review candidates, not confirmed bugs. Lint follows data flow, not arithmetic, so a value that reaches a sink through a hash or selector counts as constrained. Lint is skipped when an artifact decodes only partly. A comparison lists the findings that are new in the candidate.

**Accuracy.** The corpus compiles Midnight's official examples and NFT contracts, three OpenZeppelin contracts and seven seeded cases with Compact 0.37.0: 78 circuits, the largest of 732 instructions. Every circuit must decode completely, and each finding must match its expected rule and subject exactly.

| Corpus | Circuits | Expected | Matched | Unexpected | Missed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Midnight examples, Counter template and NFT contracts | 42 | 2 | 2 | 0 | 0 |
| OpenZeppelin token issuer, ECDSA multisig and confidential token | 29 | 2 | 2 | 0 | 0 |
| Seeded arithmetic cases | 7 | 7 | 7 | 0 | 0 |

Two upstream notes are in voting's `cast`, which hashes `voterKey(sk)` only to pass it to a witness. The other two are in the confidential token's `balanceOf` and `pendingOf`: for `if (!member(account))` the compiler computes the negation but branches on the original bit, so the negation is never read. Both match the compiled code. These figures cover these cases only. The compiler can erase source expressions. Reproduce them with `node scripts/corpus.mjs --require-compiler`, and set `CIRSIE_COMPACT` to try another release. [Sources and licences](tests/corpus/upstream/README.md)

### Accept a reviewed finding

Add `.cirsie.json` to the project, or beside a standalone artifact:

```json
{"ignore": [{"code": "unused_input", "input": "%second.1", "reason": "Kept for interface compatibility."}]}
```

The code is exact and the reason must not be blank. An `instruction` (a zero-based row) or an `input` (a name, or a position in ZKIR 2.0) narrows the entry. Without one, the entry covers the whole code. Accepted findings stay visible with their reason in the editor, `lint --json`, MCP and SARIF suppressions. Gates count only active findings, and entries that match nothing are reported as stale. Instruction indexes can shift after a recompile.

## Circuit size

A compile without `--skip-zk` writes `build/keys/<circuit>.verifier`. Cirsie reads the size parameter **k** (the circuit uses a domain of 2^k rows) and the public-input count from that key. It shows them as **Circuit size** in the sidebar, the CLI, comparisons and MCP. Each +1 in k doubles the domain.

- k is read, never estimated. Size depends on lookup tables and gadgets, not on opcode counts.
- Cirsie gives no time or memory figures. Midnight publishes [measured figures by k](https://docs.midnight.network/guides/local-proving).
- A key older than its artifact is flagged and never compared.
- Two layouts are accepted: `v7` from Compact 0.36 and later, whose two copies of k must agree, and `v6` from Compact 0.30 and 0.31. Any other layout is reported as unreadable.
- `node scripts/check-keys.mjs` checks that k matches the toolchain's own `zkir-v3` (v7) or `zkir` (v6, when Compact 0.31.0 is installed) `mock-compile`.

## CLI

```sh
node bin/cirsie.mjs <command>    # or run `npm link` once, then `cirsie`
cirsie analyze build/zkir/update.zkir
cirsie lint build/zkir/update.zkir --fail-on warning
cirsie diff old/update.zkir new/update.zkir --fail-on opcode:ec_mul,instructions:+10%,lint,k
cirsie trace build/zkir/update.zkir '#12' --direction backward --depth 3
```

Every command takes `--json`, `--max-bytes` and `--max-instructions`. `lint` and `diff` also take `--sarif`, and `diff` takes `--markdown`. Exit codes are 0 for success, 1 when a `--fail-on` rule matches and 2 for usage or input errors.

| `diff --fail-on` rule | Fails when |
| --- | --- |
| `changes` | Any instruction differs |
| `metadata` | The version, commitment flag, inputs or output types changed |
| `lint` | The candidate has new active findings, or lint could not run on both |
| `opcode:<name>` | That opcode's count rose |
| `instructions:+<n>` or `+<n>%` | The instruction count grew by more than the limit |
| `k` | k rose, or either build has no current key |

SARIF 2.1.0 uses the lint codes as rule IDs, with paths relative to the working directory. In CI, run `cirsie diff` on the two builds and let the exit code fail the job.

**Native engine.** For large circuits, build the Rust engine once with `cargo build --release --manifest-path engine/Cargo.toml`. The CLI then uses it for `analyze`, `lint`, `diff` and `trace`, and its output is byte for byte the same as without it. Set `CIRSIE_ENGINE` to a binary path to use another build, or to `off` to use the JavaScript core. The editor, browser preview and MCP server always use the JavaScript core.

## Agents (MCP and Claude Code)

`cirsie mcp` serves six read-only tools over stdio:

| Tool | Returns |
| --- | --- |
| `analyze_zkir` | Version, inputs, opcode counts, coverage, diagnostics, lint counts and circuit size |
| `lint_zkir` | Active and accepted findings |
| `compare_zkir` | Changes, opcode deltas, signature changes, new findings and the k change |
| `trace_zkir` | Backward or forward dependencies of one instruction |
| `find_instructions` | Instructions by opcode or identifier |
| `get_instruction` | One instruction with its operands, producers, consumers and findings |

```sh
claude mcp add cirsie -- node "$PWD/bin/cirsie.mjs" mcp     # register the server alone
claude plugin marketplace add . && claude plugin install cirsie@cirsie-tools   # or install the plugin with its review skill
```

With the plugin, run `/cirsie:cirsie-review` and give it the paths of the two artifacts. Relative paths resolve against the server's working directory. Results are capped at 24 KiB. The server caches up to eight analyses and checks each file's mtime and SHA-256 before reusing an analysis. It negotiates MCP revisions from November 2024 to July 2026.

## Reference

**ZKIR versions.** Decoding is structural and pinned to upstream revisions. It is not a type checker or a proof verifier.

| Layout | Opcodes | Upstream pin |
| --- | ---: | --- |
| 2.0 (indexed memory) | 26 | `9da0b63cde` |
| 3.0, without and with `outputs` | 25 / 34 | `b5d3e965a1` / `9c54da5569` |
| 3.1 | 47 | `446c7fecc6` |
| 3.2 | 47 | `7a51b3385b` |

`tests/fixtures/schema-reference.json` pins every layout, and `npm test` fails if the decoder drifts from it. `node scripts/watch-upstream-schema.mjs <main|zkir-v3>` compares the pins with upstream. Unknown future versions are refused. In 2.0, rows after an unknown opcode stay raw, because their memory layout is unknown. [Fixture provenance](tests/fixtures/UPSTREAM.md)

**Comparison.** Besides instructions, a comparison checks the version, the input signature (only the input count in 2.0), the output types and the commitment flag. It also reports whether the two files are byte-identical, differ only in formatting, or differ in content. Instructions are matched by exact content, so a renamed identifier shows as a removal plus an addition. Large circuits are aligned on anchors within a budget of 2,000,000 cells. Past that budget, the report is marked approximate.

**JSON export.** `schema_version` 1 is stable. New fields are only added: `contentSha256`, `lint`, `provingSize` and the `comparison.*` fields `metadata`, `provenance`, `fieldsMatch`, `lint.newFindings` and `provingSize`.

**Limits.** By default Cirsie reads files up to 4 MiB with up to 20,000 instructions. A single instruction can have 65,536 operands and 1 MiB of JSON. To open a larger circuit, raise both limits: `--max-bytes` and `--max-instructions` (up to 500,000) in the CLI, or `zkirExplorer.maxArtifactBytes` and `zkirExplorer.maxInstructions` (up to 100,000) in VS Code. The edge and JSON value caps grow with the instruction limit. Large circuits average about 100 bytes per instruction. The editor ceiling is lower because it sends the whole graph to its view, which is 42 MB at 100,000 instructions; use the CLI beyond that.

**Performance.** On a Ryzen 7 5800H with Node 22 and Chromium 149 (medians of three runs; selection p95 is about 17 ms in every case):

| Circuit | Instructions | Analysis | Editor worker | First graph frame (1200 × 900) |
| --- | ---: | ---: | ---: | ---: |
| OpenZeppelin `burn` | 732 | 18.3 ms | 110 ms | 80 ms |
| Midnight Passport `verify_webauthn_profiled` | 9,365 | 146 ms | 414 ms | 113 ms |
| First 100,000 instructions of Passport's variable WebAuthn probe | 100,000 | 875 ms | 3.0 s | 474 ms |
| The whole probe, CLI only | 407,311 | 5.5 s, 0.84 GB | | |

With the native engine the CLI handles the whole probe 3.5 to 4.7 times faster. The times below are wall time including Node start-up, medians of three runs:

| Command on the 407,311-instruction probe | JavaScript core | Native engine |
| --- | ---: | ---: |
| `cirsie lint` | 6.8 s | 1.5 s |
| `cirsie analyze --json` (190 MB of output) | 9.0 s | 2.4 s |
| `cirsie diff` against its first 200,000 instructions | 10.3 s | 2.9 s |

All 1,152 artifacts compiled from 217 public contracts decoded completely. Reproduce with `node scripts/benchmark.mjs --artifact build/zkir/burn.zkir --chrome /path/to/chromium`, adding `--max-bytes` and `--max-instructions` for large circuits.

**Browser preview.** `npm run dev` serves the same analyzer at `http://127.0.0.1:5173`. Files stay in the browser.

## Development

```sh
npm run validate               # typecheck, native engine (if cargo is installed), unit tests, CLI, MCP, VSIX contents
npm run validate -- --full     # + compiled corpus, key check, web build, VS Code smoke
npm run validate:watch         # fast checks on save
npm run test:vscode [-- 1.85.0]  # packaged VSIX in an isolated profile (needs a display; WSLg works)
```

`npm pack ./packages/cli` builds the standalone CLI. `npm run package:release -- --out <dir> --graph <png> --comparison <png>` stages the VSIX, CLI and listing. Publishing requires the owner's approval. Licensed under Apache-2.0. See [CHANGELOG](CHANGELOG.md), [ROADMAP](docs/ROADMAP.md) and [POLICY](POLICY.md) for contribution rules.
