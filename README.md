# Cirsie · ZKIR Explorer for VS Code

![Cirsie logo](extension/logo.png)

Cirsie lets you inspect and compare Midnight circuit artifacts in VS Code. It reads the files locally and shows how values flow between instructions.

## What is ZKIR?

**ZKIR** stands for **zero-knowledge intermediate representation**. When the Midnight Compact compiler builds a smart contract circuit, it produces ZKIR instructions that describe its arithmetic, constraints, and data flow. The Midnight toolchain evaluates those instructions and can compile the circuit into proving and verifying keys. [Midnight ZKIR reference](https://github.com/midnightntwrk/midnight-zkir#readme)

```text
Compact source (.compact) → Compact compiler → circuit artifact (.zkir)
```

Cirsie opens the text artifact at the end of this pipeline. The bundled artifacts use ZKIR 3.1 and were compiled with Compact 0.36.1. Cirsie recognizes ZKIR 2.0, 3.0, 3.1 and 3.2 with partial opcode coverage. [Compact 0.36 release notes](https://docs.midnight.network/relnotes/compact/toolchain-0.36.0)

## Why use Cirsie?

- **Trace a value through the compiled circuit.** Select an instruction to inspect its operands and follow links to the instructions that produce or consume its values.
- **See what changed between builds.** Compare the same circuit before and after a source change to see opcode counts and changed instructions. The bundled comparison shows how changing `x + 1` to `x * x + 1` introduces a `mul` instruction.
- **Investigate an unfamiliar artifact.** Inspect raw instructions alongside decoded operands and warnings for unsupported opcodes or unresolved identifiers.

Cirsie performs structural inspection. Proof verification, semantic equivalence, and estimates of proving time or memory are outside its scope. When the compiler has written a verifier key, Cirsie reports the circuit size it records.

## Set up Cirsie

### Build and install the extension

Use desktop VS Code and Node.js 22. Clone the repository and build the VSIX.

```sh
git clone https://github.com/Minhcardanian/cirsie.git
cd cirsie
npm ci
npm run package -- --out ./cirsie.vsix
```

In VS Code, open the Command Palette and run **Extensions: Install from VSIX…**. Select `cirsie.vsix`. For a Remote WSL workspace, install from the window connected to WSL and confirm the extension appears under the WSL group in Extensions. [VS Code WSL extension guide](https://code.visualstudio.com/docs/remote/wsl#managing-extensions)

### Open a finding in Compact source

Start in the clone with the extension installed and Compact 0.37.0 available (`compact update 0.37.0 --no-set-default`). Open this folder in VS Code so Cirsie can find the contract beside its build.

1. In the project terminal, run `compact compile +0.37.0 --skip-zk tests/corpus/seeded/arithmetic.compact ./build`.
2. Run **ZKIR Explorer: Open Baseline** and choose `build/zkir/sumTerms.zkir`. Open **ZKIR Explorer** in the Activity Bar and expand **Lint**. The circuit declares `%second.1` but never reads it.
3. Run **ZKIR Explorer: Explain a Lint Finding** and select the unused input. The graph says that no instruction reads it. Return to **Lint** and select that finding. **Approximate Compact source** opens `second` on line 15 of `arithmetic.compact`. The return expression uses only `first`. The Problems panel keeps the exact ZKIR range and provides a related link to the Compact selection.

The compiler emits a JavaScript source map. Its ZKIR output omits row-to-source ranges. Cirsie matches an exported circuit name, then a parameter, local binding or unique witness call. Its weakest match opens the circuit declaration and says so. Choose the source when two files tie. With no match, the finding opens in ZKIR. Source search covers up to 40 Compact files in the artifact's workspace folder and reads up to 256 KiB per file. Standalone artifacts retain their exact ZKIR locations. [Compiler ZKIR printer](https://github.com/LFDT-Minokawa/compact/blob/7fa3a117c5e7efe9d2c51da04263e5f0b3509144/compiler/zkir-v3-passes/print-zkir-v3.ss#L29-L78)

### Try the bundled circuits

1. Run **ZKIR Explorer: Load Example Baseline**. Select **#0 add** and follow its consumer **#2 impact** in the dependency graph.
2. Run **ZKIR Explorer: Compare with Candidate** and choose `public/examples/changed.zkir`. The report should show **4 → 5 instructions** and **`mul` 0 → 1**.
3. Run **ZKIR Explorer: Load Complex Example** for a 22-instruction circuit with branching data flow. It opens at **#3 add**, which reads two producers and is read by three consumers. **#10** reads the same value twice, so its card lists both operand links.

### Find and trace an instruction

The dependency view renders the visible rows as you scroll. Arrow keys browse the list and Enter opens the focused instruction. **ZKIR Explorer: Go to Instruction #N** jumps from the Command Palette. Use the page buttons to reach the rest, or type an instruction number such as `#224` in the **Instruction number** box and press Enter. Typing `#224` in the search box also matches that exact instruction. Filter by opcode or decode state. When the selected instruction is hidden by a filter, the list says so and **Show in list** clears the filters. **←** and **→** move in file order. **⇤** and **⇥** move between matches in the current list.

The trace shows the values an instruction **reads from** and the instructions that **read** its value. Each lane shows up to 40 neighbors at a time. Use **Previous** and **Next** to reach the rest. In a narrow editor the lanes stack on one rail. **Go to instruction details** jumps past a long trace.

### Compare two builds

After **Compare with Candidate**, the sidebar shows a **Candidate** node with its diagnostics, details and a **Changes** list. Select a change to open that instruction on its side. Added instructions exist only in the candidate and removed ones only in the baseline. Use the **Baseline** and **Candidate** switch in the dependency view, or **ZKIR Explorer: Switch Baseline and Candidate**. Each side keeps its own selection. **ZKIR Explorer: Browse Instruction Changes** lists changes in a picker.

- **ZKIR Explorer: Reload Artifacts** reads both files again. If the baseline cannot be read, the last successful analysis stays and the sidebar says so. If only the candidate fails, the comparison is cleared with a notice.
- Opening a different baseline clears the comparison and shows a notice.
- **ZKIR Explorer: Clear Candidate** removes the comparison.
- Each comparison opens its own read-only report, so an older report tab keeps its contents.

### Export evidence

**ZKIR Explorer: Export Analysis JSON** writes the baseline, and the candidate and comparison when present. **ZKIR Explorer: Export Comparison Markdown** writes the report. Both export the artifacts selected when the command started, even if another file loads while the save dialog is open. Both commands also accept a target URI argument, which skips the dialog.

### What a comparison checks

Besides instructions, a comparison reports the ZKIR version, ordered input signature, output types and the communications commitment flag. Output types are shown as unavailable, not as empty, for ZKIR versions that do not record them. Indexed ZKIR 2.0 artifacts carry only an input count, so inputs are compared by count. The report also says whether the artifacts are byte-identical, differ only in formatting (same parsed content, different hashes), or differ in content.

The JSON export keeps `schema_version` 1 and adds fields only: `artifact.contentSha256` (SHA-256 of the canonical parsed JSON), `comparison.metadata` (`version`, `commitment`, `inputs`, `outputs`), `comparison.provenance` (`bytesIdentical`, `contentIdentical`, `state`) `comparison.fieldsMatch`, a `lint` object on each artifact, `comparison.lint.newFindings`, a `provingSize` object on each artifact and `comparison.provingSize` (`before`, `after`, `delta`, `domainFactor`, or `null` without both keys). Existing fields are unchanged.

### Find values nothing constrains

Cirsie lints every artifact it opens. A *sink* is an instruction that binds values into the proof: a constraint, an assertion, an `impact` or an output. Cirsie walks back from every sink and reports what it never reaches.

| Finding | Severity | Meaning |
| --- | --- | --- |
| `unused_input` | warning | A circuit input is never read. |
| `unconstrained_input` | warning | An input is read, but Cirsie found no path from it to a sink. |
| `unconstrained_witness` | warning | A `private_input` never reaches a sink. |
| `no_effect` | note | An instruction's result is read, but nothing that reads it reaches a sink. |
| `unused_result` | note | An instruction's result is never read. |

In VS Code, findings and decoder diagnostics appear in the **Problems** panel on the instruction or input they name, under a **Lint** node in the sidebar, and as a chip in the dependency view that opens the full list. **Has lint findings** in the status filter narrows the instruction list. In an open artifact's editor, hovering over an identifier such as `%x.0` shows the instruction that defines it and the instructions that read it, and **Go to Definition** jumps to the defining instruction.

When the baseline or candidate file changes on disk, for example after `compact compile`, Cirsie reloads both and updates the comparison without a dialog. Set `zkirExplorer.autoReload` to `false` to reload manually instead.

Findings are review candidates, not confirmed bugs. Cirsie follows data flow, not arithmetic, so a value that reaches a sink only through a hash or a selector still counts as constrained. When an artifact only partly decodes, the lint does not run, because missing edges would produce false findings. A comparison lists findings that are new in the candidate.

### Lint precision and recall

The corpus builds six official Midnight contracts, two OpenZeppelin multisig contracts and seven labeled arithmetic cases from source with Compact 0.37.0. Its largest circuit, the token issuer's `burn`, has 732 instructions. It requires every emitted circuit to decode completely and matches each finding by rule and exact input or instruction. An unexpected or missing note also fails the check.

| Labeled corpus | Circuits | Expected findings | Matched | Unexpected | Missed | Precision | Recall |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Official examples and Counter DApp template | 20 | 2 | 2 | 0 | 0 | 100% | 100% |
| OpenZeppelin token issuer and ECDSA multisig | 15 | 0 | 0 | 0 | 0 | — | — |
| Seeded arithmetic cases | 7 | 7 | 7 | 0 | 0 | 100% | 100% |
| Combined | 42 | 9 | 9 | 0 | 0 | 100% | 100% |

The two upstream findings are notes in the voting example's `cast`. The circuit computes `voterKey(sk)` once only to pass it to the `voterPath` witness, so that hash and its byte conversion reach no constraint. A second `voterKey(sk)` call is checked against the path.

Five seeds leave an input unused. In one, the compiler discards a `disclose(...)` expression. In another, the circuit returns one reading publicly and omits an intended equality check. Cirsie flags the unused reference reading. Two other seeds leave a witness value disconnected. A disclosure that reaches an output counts as anchored even if it has no separate assertion. The percentages describe these cases. The compiler can erase source expressions, and the corpus supplies no recall estimate for other rules or compiler versions.

Run `compact update 0.37.0 --no-set-default` and `node scripts/corpus.mjs --require-compiler` to reproduce the table. Set `CIRSIE_COMPACT` to try another installed release. The full validator skips the corpus if the Compact executable is absent. An installed Compact with a missing pin fails with the install command. [Contract sources, licenses and selection](tests/corpus/upstream/README.md)

### Inspect a circuit from your own contract

If you already have a UTF-8 JSON `.zkir` file, run **ZKIR Explorer: Open Baseline** and select it. To generate one from Compact source, install the Compact toolchain and use a compiler version appropriate for your project. This example pins the release the lint corpus is checked against. [Compact installation guide](https://docs.midnight.network/getting-started/installation)

```sh
compact update 0.37.0 --no-set-default
compact compile +0.37.0 --skip-zk path/to/contract.compact ./build
```

Open the relevant `build/zkir/<circuit>.zkir` file. The `--skip-zk` option emits the circuit artifacts while skipping key generation.

### Circuit size from verifier keys

A compile without `--skip-zk` writes `build/keys/<circuit>.verifier` beside `build/zkir/<circuit>.zkir`. The key records the size parameter k that key generation chose: the circuit is laid out in a domain of 2^k rows. Cirsie reads k and the public-input count from the key and shows them in the sidebar as **Circuit size**, in `cirsie analyze`, in comparisons and in the `analyze_zkir` and `compare_zkir` tools. A comparison shows the change as a domain factor: each +1 in k doubles the domain. `cirsie diff --fail-on k` fails when k rises, and also when either build has no key.

Cirsie reads k from the key. It does not estimate k from the instructions, because the size depends on the lookup tables and gadgets the prover lays out, not on opcode counts. It shows no time or memory figures, which depend on the machine. Midnight publishes [measured proving time and memory by k](https://docs.midnight.network/guides/local-proving) for one reference machine. A key older than its artifact may describe an earlier circuit, for example after a later `--skip-zk` build. Cirsie marks such a key and does not compare it, so `--fail-on k` fails instead of passing on an old size. The editor watches the key as well as the artifact, because key generation finishes seconds after the artifact is written. Cirsie accepts only the `midnight:verifier-key[v7]` layout and checks the two copies of k inside it. Any other layout is reported as unreadable.

`node scripts/check-keys.mjs` compiles two corpus contracts with key generation. It checks that k from each of the six verifier keys equals the k reported by the toolchain's own `zkir-v3 mock-compile` for the same artifact. `npm run validate -- --full` runs this check.

### Decoder coverage

Cirsie decodes data flow with structural rules pinned to upstream revisions. This is structural coverage, not authoritative validation: it is not the Ledger type checker, a proof verifier, or a semantic equivalence check.

| Layout | Opcodes | Upstream revision |
| --- | ---: | --- |
| ZKIR 2.0 (indexed memory) | 26 | `9da0b63cde` |
| ZKIR 3.0, no output signature | 25 | `b5d3e965a1` |
| ZKIR 3.0 with `outputs` signature | 34 | `9c54da5569` |
| ZKIR 3.1 | 47 | `446c7fecc6` |
| ZKIR 3.2 | 47 | `7a51b3385b` |

`tests/fixtures/schema-reference.json` records each layout's opcodes, operand fields, definition fields (or 2.0 memory slots) and metadata fields. `npm test` fails if `src/schema.js` drifts from it. After a reviewed schema change, regenerate it with `node scripts/update-schema-reference.mjs`. The reference detects accidental drift; confirm intentional changes against the upstream revision. Behavior that is deliberately not validated is listed under `intentionallyNotValidated` in the same file.

In ZKIR 2.0, a row after an unknown opcode cannot be resolved because its memory layout is unknown. Those rows keep their raw data, are marked `skipReason: "memory_indeterminate"`, and one `undecoded_after_unknown` diagnostic names the affected range. In ZKIR 3.x an unknown opcode does not stop later rows from decoding. Unresolved operands never create dependency edges.

The stable ZKIR 3.2.1 library accepts the 3.2 document label with the same 47 instruction layouts as the 3.1 pin. The upstream four-instruction example exercises the new label. Unrecognized future versions fail explicitly. [Stable ZKIR changelog](https://github.com/midnightntwrk/midnight-zkir/blob/7a51b3385bbf4bce3604df87a7c70867c9ab43c0/CHANGELOG.md) · [Fixture provenance](tests/fixtures/UPSTREAM.md)

The **Upstream ZKIR schema** workflow checks the upstream `main` and `zkir-v3` branches each Monday at 05:23 UTC. Each branch is compared to its own reviewed revision. A changed opcode, field or serialization shape opens a review issue. Repeated observations of the same drift reuse that issue. A network failure or unreadable Rust definition fails the check. Run `node scripts/watch-upstream-schema.mjs zkir-v3` for a read-only comparison. Changes inside referenced types and serializer implementations require separate review.


## Use Cirsie from a terminal, CI or an agent

The analysis runs without VS Code. From a clone, run `node bin/cirsie.mjs`, or `npm link` once and run `cirsie`.

```sh
cirsie analyze build/zkir/update.zkir
cirsie lint build/zkir/update.zkir --fail-on warning
cirsie diff old/update.zkir new/update.zkir --fail-on opcode:ec_mul,instructions:+10%,lint
cirsie trace build/zkir/update.zkir '#12' --direction backward --depth 3
```

Every command takes `--json`, and `diff` also takes `--markdown`. The exit code is 0 on success, 1 when a `--fail-on` rule matches, and 2 for usage or input errors. `diff --fail-on` accepts `changes`, `metadata`, `lint`, `opcode:<name>` (the count rose), `instructions:+<n>`, `instructions:+<n>%` and `k` (the circuit size in the verifier keys rose). Use it in CI to stop a source change from silently growing a circuit.

### Gate a pull request and download its reports

Compile both revisions of the same circuit and keep their artifacts inside the checkout. This workflow is copyable for repositories that track their circuit artifacts. Change `artifacts/update.zkir` to the path your team reviews. For compiler-generated artifacts, supply the output of each revision's build instead.

```yaml
name: Circuit review
on: pull_request
permissions:
  contents: read
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          fetch-depth: 0
          persist-credentials: false
      - name: Read the pre-change circuit
        id: baseline
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
        run: |
          dir=$(mktemp -d .cirsie-baseline-XXXXXXXX)
          git show "$BASE_SHA:artifacts/update.zkir" > "$dir/update.zkir"
          echo "path=$dir/update.zkir" >> "$GITHUB_OUTPUT"
      - uses: Minhcardanian/cirsie@e4d6c56329445cb11dbae09b78f976d00305bce8
        with:
          baseline: ${{ steps.baseline.outputs.path }}
          candidate: artifacts/update.zkir
          fail-on: lint,instructions:+5%
          upload-code-scanning: 'false'
```

This pin includes project acceptances. Pin subsequent updates to a revision your team has reviewed. The default gate fails on a new lint finding or instruction growth above 5%. Each comparison adds Markdown to the job summary and uploads both Markdown and SARIF as a workflow artifact, including when a rule matches. Give each comparison a unique `report-name`. For code scanning on a trusted branch, grant the job `security-events: write` and enable `upload-code-scanning`. PR annotations require the reported lines to be in the checked-in diff. [GitHub SARIF support](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/sarif-support)

Use `cirsie lint candidate.zkir --sarif` or `cirsie diff baseline.zkir candidate.zkir --sarif` locally. SARIF 2.1.0 uses each lint code as its rule ID. Locations use artifact paths relative to the working directory. ZKIR 2.0 inputs are recorded as a count, so input findings identify the file. A diff includes every candidate finding and marks it new or unchanged when both sides decode completely. Partial decodes add a tool notification. Gate failures also go to stderr and preserve the CLI exit status. [SARIF schema](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json)

### Accept a reviewed finding

Place `.cirsie.json` in the project directory where you run Cirsie or start its MCP server. VS Code reads the file in each artifact's workspace folder, or beside a standalone artifact. Reloading picks up config changes. The auto-reload setting also covers creation and deletion of the config.

```json
{
  "ignore": [
    {"code": "unused_input", "input": "%second.1", "reason": "This build keeps the second hardware channel for interface compatibility."}
  ]
}
```

Use an exact, case-sensitive code and a nonblank reason. A numeric `instruction` selects a zero-based row. An `input` selects a declared name or the position as a string in ZKIR 2.0. Without either selector, an entry accepts every finding of that code in the project. A matching subject-specific entry supplies the reason ahead of a code-wide entry. Instruction indexes can shift after recompilation.

The CLI and the editor count active findings. Accepted reasons appear under **Lint** in the Circuit Inspector, in `lint --json`, in the MCP lint tool and in SARIF external suppressions. The comparison gate fails on new **active** findings. Reports label entries that match nothing in the artifact being reviewed. A partial decode cannot establish whether an entry has gone stale. The version 1 evidence export keeps all structural findings and adds active findings, counts and accepted reasons. The browser preview reads only files selected in the browser and does not discover a workspace config.

### Review a build with Claude Code

From a fresh Cirsie clone, register the local marketplace and install the plugin. Node.js 22 must be available on the path used by Claude Code.

```sh
claude plugin marketplace add .
claude plugin install cirsie@cirsie-tools
```

Start Claude Code in the contract project and run `/cirsie:cirsie-review` with the two artifact paths. The skill uses `analyze_zkir` for coverage, `lint_zkir` for active and accepted findings, `trace_zkir` to follow a value and `compare_zkir` for build changes. Use `find_instructions` and `get_instruction` to inspect individual readers. Run `node scripts/check-plugin.mjs --install` from the clone to reproduce installation and all six tool calls in a temporary profile. The plugin server runs locally and needs no npm install. [Claude Code plugin reference](https://code.claude.com/docs/en/plugins/manifest-reference)

### Agent tools (MCP)

The server supports July 2026 discovery and per-request version metadata, and also negotiates the November 2025, June 2025, March 2025 and November 2024 revisions on stdio. The process caches up to eight raw analyses with an 8 MiB combined input budget. It checks absolute path, nanosecond mtime and SHA-256 on each read and reloads project acceptances for every request. Tool responses carry list counts and label shortened previews. Each structured result and its text representation is limited to 24 KiB. [MCP version negotiation](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning)

`cirsie mcp` serves read-only tools over stdio using the Model Context Protocol. Agents such as Claude Code can then inspect circuits directly:

| Tool | Returns |
| --- | --- |
| `analyze_zkir` | Version, inputs, opcode counts, decoder coverage, diagnostics and lint counts |
| `lint_zkir` | Lint findings, bounded by `limit` |
| `compare_zkir` | Changes, opcode deltas, signature changes and new lint findings |
| `trace_zkir` | Backward or forward dependencies from one instruction |
| `find_instructions` | Instructions by opcode or by an identifier they read or define |
| `get_instruction` | One instruction with operands, producers, consumers and findings |

Register it with Claude Code from the repository root:

```sh
claude mcp add cirsie -- node "$PWD/bin/cirsie.mjs" mcp
```

Relative artifact paths resolve against the server's working directory. Results are capped so a large circuit does not flood the agent's context.

## Reference

### Browser preview

`npm run dev` serves a browser version at `http://127.0.0.1:5173`. It uses the same analyzer and comparison as the extension. Load the example comparison or open local files, then filter, page, review lint findings and export JSON or Markdown. Files stay in the browser.

### Limits

Cirsie reads artifacts up to 4 MiB by default (`zkirExplorer.maxArtifactBytes`), with at most 20,000 instructions and 60,000 dependency edges. A single instruction may hold up to 65,536 operand entries and 1 MiB of JSON, enough for the wide `impact` Compact emits when a ledger write stores a `Bytes<1024>` value. Comparison matches exact parsed instructions, so a renamed identifier appears as a removal and an addition. Matching first takes the common prefix and suffix. The rest gets an exact longest common subsequence while it fits a 2,000,000-cell budget. Beyond that, instructions that occur once on each side anchor the alignment, and each section between anchors is aligned exactly. A section that still exceeds the budget is compared by position, and the report marks the result approximate. The Markdown report lists the first 100 differences with the total. The JSON export and the sidebar list all of them.

### Performance

The OpenZeppelin token issuer's `burn` is the largest artifact in the 42-circuit corpus. It has 73,105 bytes, 732 instructions and 971 edges. On a Ryzen 7 5800H with Node 22.13.1 and Chromium 149, median analysis took 35.6 ms, same-artifact comparison 9.8 ms and a fresh worker 132.1 ms. The graph message was 291,104 bytes. The table shows medians of three benchmark runs, each with 200 selection moves.

| Viewport | First graph frame | Selection p95 | Most list rows mounted |
| --- | ---: | ---: | ---: |
| 1200 × 900 | 108.7 ms | 17.2 ms | 26 |
| 375 × 800 | 62.8 ms | 16.9 ms | 8 |

A compiler test case with 2,020 instructions and one 2,051-operand `impact` analyzed in 120.6 ms, with a 17.1 ms selection p95 at 1200 × 900. Across 1,152 artifacts compiled from 217 public contracts, every artifact decoded completely.

Reproduce with `compact compile +0.37.0 --skip-zk tests/corpus/upstream/openzeppelin/multisig/examples/NativeShieldedTokenIssuerExample.compact ./build` and `node scripts/benchmark.mjs --artifact build/zkir/burn.zkir --chrome /path/to/chromium`. A refused artifact is reported as a table row instead of stopping the run. Frame timings include connector layout and exclude VS Code IPC and display paint.

### Explain a finding and inspect a change

Choose **Explain finding** in the lint panel to follow its forward path. The graph marks the last readers and reports any omitted nodes. The extension shows up to 200 downstream nodes. The browser preview shows up to 80 nodes and 120 links. In a comparison report, the signed opcode chart shows relative changes. Follow a baseline or candidate instruction number to inspect that side of the comparison.

### Prepare release packages

Cirsie-owned code uses Apache-2.0. The extension package is private. Run `npm pack ./packages/cli --pack-destination /path/to/output` to prepare the standalone CLI. To stage the VSIX, CLI tarball, Marketplace preview and two screenshots together, run `npm run package:release -- --out /path/to/output --graph /path/to/graph.png --comparison /path/to/comparison.png`. The VSIX is for both VS Code Marketplace and Open VSX. The placeholder publisher is `local-zkir`. The public listing expects the PNGs as assets of the corresponding versioned GitHub release.

### Development checks

```sh
npm run validate               # typecheck, unit tests, CLI and MCP checks, VSIX contents
npm run validate -- --full     # also the compiled corpus, web build and packaged VS Code smoke
npm run validate:watch         # re-run the fast checks on every save
npm test
npm run build
npm run test:vscode            # packaged VSIX in an isolated profile, current stable VS Code
npm run test:vscode -- 1.85.0  # the minimum supported VS Code version
```

The VSIX contents check follows every module the extension imports and fails if `.vscodeignore` leaves one out. `npm run test:vscode` downloads VS Code into `.vscode-test/`, installs the packaged VSIX into a temporary profile and runs `tests/vscode-smoke.cjs`. On Linux it needs a display. Under WSL, WSLg provides one.
