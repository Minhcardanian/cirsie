# Cirsie · ZKIR Explorer for VS Code

![Cirsie logo](extension/logo.png)

Cirsie inspects and compares Midnight circuit artifacts locally: in VS Code, a terminal, CI or an AI agent.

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

**Accuracy.** The corpus compiles Midnight's official examples, two OpenZeppelin contracts and seven seeded cases with Compact 0.37.0: 42 circuits, the largest of 732 instructions. Every circuit must decode completely, and each finding must match its expected rule and subject exactly.

| Corpus | Circuits | Expected | Matched | Unexpected | Missed |
| --- | ---: | ---: | ---: | ---: | ---: |
| Midnight examples and Counter template | 20 | 2 | 2 | 0 | 0 |
| OpenZeppelin token issuer and ECDSA multisig | 15 | 0 | 0 | 0 | 0 |
| Seeded arithmetic cases | 7 | 7 | 7 | 0 | 0 |

The two upstream notes are in voting's `cast`. It hashes `voterKey(sk)` only to pass it to a witness, which matches the source. These figures cover these cases only. The compiler can erase source expressions. Reproduce them with `node scripts/corpus.mjs --require-compiler`, and set `CIRSIE_COMPACT` to try another release. [Sources and licences](tests/corpus/upstream/README.md)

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
- Only the `midnight:verifier-key[v7]` layout is accepted, and its two copies of k must agree.
- `node scripts/check-keys.mjs` checks that k matches the toolchain's own `zkir-v3 mock-compile`.

## CLI

```sh
node bin/cirsie.mjs <command>    # or run `npm link` once, then `cirsie`
cirsie analyze build/zkir/update.zkir
cirsie lint build/zkir/update.zkir --fail-on warning
cirsie diff old/update.zkir new/update.zkir --fail-on opcode:ec_mul,instructions:+10%,lint,k
cirsie trace build/zkir/update.zkir '#12' --direction backward --depth 3
```

Every command takes `--json`. `lint` and `diff` also take `--sarif`, and `diff` takes `--markdown`. Exit codes are 0 for success, 1 when a `--fail-on` rule matches and 2 for usage or input errors.

| `diff --fail-on` rule | Fails when |
| --- | --- |
| `changes` | Any instruction differs |
| `metadata` | The version, commitment flag, inputs or output types changed |
| `lint` | The candidate has new active findings, or lint could not run on both |
| `opcode:<name>` | That opcode's count rose |
| `instructions:+<n>` or `+<n>%` | The instruction count grew by more than the limit |
| `k` | k rose, or either build has no current key |

SARIF 2.1.0 uses the lint codes as rule IDs, with paths relative to the working directory.

### GitHub Action

For a repository that commits its artifacts, compare the pull request with its base:

```yaml
on: pull_request
permissions: {contents: read}
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with: {fetch-depth: 0, persist-credentials: false}
      - id: baseline
        env: {BASE_SHA: '${{ github.event.pull_request.base.sha }}'}
        run: |
          dir=$(mktemp -d .cirsie-baseline-XXXXXXXX)
          git show "$BASE_SHA:artifacts/update.zkir" > "$dir/update.zkir"
          echo "path=$dir/update.zkir" >> "$GITHUB_OUTPUT"
      - uses: Minhcardanian/cirsie@<reviewed-commit>
        with:
          baseline: ${{ steps.baseline.outputs.path }}
          candidate: artifacts/update.zkir
          fail-on: lint,instructions:+5%
          upload-code-scanning: 'false'
```

The action writes the Markdown report to the job summary and uploads the Markdown and SARIF reports as a workflow artifact, even when a rule fails. Give each comparison its own `report-name`. For code scanning, grant `security-events: write` and set `upload-code-scanning: 'true'`.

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

`tests/fixtures/schema-reference.json` pins every layout, and `npm test` fails if the decoder drifts from it. A weekly workflow compares the pins with upstream and opens an issue when they differ. Unknown future versions are refused. In 2.0, rows after an unknown opcode stay raw, because their memory layout is unknown. [Fixture provenance](tests/fixtures/UPSTREAM.md)

**Comparison.** Besides instructions, a comparison checks the version, the input signature (only the input count in 2.0), the output types and the commitment flag. It also reports whether the two files are byte-identical, differ only in formatting, or differ in content. Instructions are matched by exact content, so a renamed identifier shows as a removal plus an addition. Large circuits are aligned on anchors within a budget of 2,000,000 cells. Past that budget, the report is marked approximate.

**JSON export.** `schema_version` 1 is stable. New fields are only added: `contentSha256`, `lint`, `provingSize` and the `comparison.*` fields `metadata`, `provenance`, `fieldsMatch`, `lint.newFindings` and `provingSize`.

**Limits.** Files are capped at 4 MiB (`zkirExplorer.maxArtifactBytes`), 20,000 instructions and 60,000 edges. A single instruction can have 65,536 operands and 1 MiB of JSON.

**Performance.** On a Ryzen 7 5800H with Node 22 and Chromium 149, OpenZeppelin's `burn` (732 instructions, 971 edges) shows these medians: analysis 35.6 ms, comparison 9.8 ms, first graph frame 108.7 ms (1200 × 900) and 62.8 ms (375 × 800). Selection p95 is about 17 ms at both sizes. A 2,020-instruction test circuit analyses in 120.6 ms. All 1,152 artifacts compiled from 217 public contracts decoded completely. Reproduce with `node scripts/benchmark.mjs --artifact build/zkir/burn.zkir --chrome /path/to/chromium`.

**Browser preview.** `npm run dev` serves the same analyzer at `http://127.0.0.1:5173`. Files stay in the browser.

## Development

```sh
npm run validate               # typecheck, unit tests, CLI, MCP, VSIX contents
npm run validate -- --full     # + compiled corpus, key check, web build, VS Code smoke
npm run validate:watch         # fast checks on save
npm run test:vscode [-- 1.85.0]  # packaged VSIX in an isolated profile (needs a display; WSLg works)
```

`npm pack ./packages/cli` builds the standalone CLI. `npm run package:release -- --out <dir> --graph <png> --comparison <png>` stages the VSIX, CLI and listing. Publishing requires the owner's approval. Licensed under Apache-2.0. See [CHANGELOG](CHANGELOG.md), [ROADMAP](docs/ROADMAP.md) and [POLICY](POLICY.md) for contribution rules.
