# Cirsie roadmap

Cirsie inspects the structure of compiled Midnight circuits. Claims about proof validity, semantic equivalence and proving costs require evidence beyond the decoded graph.

| Milestone | Acceptance evidence |
| --- | --- |
| M1 · Lint corpus | Recompile at least ten real circuits and five seeded cases. Match findings to the expected subjects, require complete decoding, and report false positives and misses. |
| M2 · CI | Validate lint and diff SARIF against the 2.1.0 schema. Run the composite action on a baseline and candidate in GitHub Actions, upload SARIF and write the comparison to the job summary. |
| M3 · Accepted findings | Apply reasoned, scoped exceptions in the CLI, MCP server and extension. Preserve suppressions in SARIF, report stale entries and test the PR gate. |
| M4 · Compact source | Check compiler source mapping. Open the corresponding source line from a finding and distinguish exact and approximate locations in the editor. |
| M5 · Agent tools | Verify content-aware MCP caching, protocol negotiation and an installed Claude Code plugin. Exercise analysis, lint, trace and comparison through stdio. |
| M6 · Schema changes | Schedule a comparison with upstream instructions and fields. Record drift in a GitHub issue and review new layouts before adding decoder support. |
| M7 · Daily use and release | Explain dead ends, trace them in the graph, support keyboard navigation and link comparison changes. Benchmark the largest real circuit, check both themes and viewport widths, and prepare the changelog and packages. |

The release check includes a timed compile-to-finding walkthrough and full validation on VS Code 1.85.0 and current stable. Marketplace and registry publication require the owner's approval.

## 2026-12-04 · Validation baseline

The initial fast check passed 90 tests, the bundled lint and diff checks, the six-tool MCP handshake and the VSIX import check. Compact 0.36.1 reports compiler revision `7fa3a117c`. The 0.36 series emits ZKIR 3.1. The installed compiler documents a JavaScript source-map flag, so the Compact linking milestone must check the generated ZKIR files separately. [Compact release notes](https://docs.midnight.network/relnotes/compact/toolchain-0.36.0)

## 2026-12-04 · Lint corpus

Two parallel investigations supplied the corpus. The source review selected entire official contracts before examining lint results. All five vendored sources and both Apache-2.0 license files were checked against their pinned upstream bytes. The seeded-case review checked unused scalar and tuple inputs, a discarded product, a discarded disclosure and two unused witness components. Recompiling repaired controls removed all six findings.

A discarded expression can disappear during compilation while its unused argument survives. An output or ledger impact also anchors a value without a separate assertion. A seventh case returns a disclosed reading and omits the intended equality assertion, leaving its reference input unused. The README reports precision and recall against seven exact finding subjects. It makes no source-wide recall claim. No reachability rule changed for these examples. A separate regression now skips lint whenever the parser marks an artifact partial, including a known opcode with a missing operand.

The next milestone adds SARIF and exercises the comparison gate in GitHub Actions. [Corpus sources and licenses](../tests/corpus/upstream/README.md) · [Compact disclosure semantics](https://docs.midnight.network/compact/reference/explicit-disclosure)

The fresh reviewer verified the source pins and caught an unsupported claim in the MCP tool description. The code-review and simplify passes led to clearer missing-compiler guidance and use of the parser's coverage status. The possible source-attribution discrepancy was ruled out by byte comparison. A loaded test run exposed a watcher test that checked after a fixed 600 ms. It now waits for the real diagnostics update and retains the original assertions.

The final full check passed 91 tests, compiled 14 clean and seven seeded circuits with zero unexpected or missed findings, and exercised the installed VSIX on VS Code 1.149.0. The cold webview check waits for its real render acknowledgment. The smoke profile disables unrelated AI features and the startup editor.

## 2026-12-04 · CI reports

The SARIF research pass verified the OASIS Errata 01 Draft 4 schema against its published bytes. The Actions research pass exercised report creation for clean, policy-failing, malformed and partially decoded artifacts, filenames with punctuation, and Markdown beyond GitHub's 1 MiB summary limit. The action keeps a downloadable copy of the full reports and enables code scanning explicitly in its trusted branch job. [SARIF standard](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html) · [GitHub job summaries](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#adding-a-job-summary)

Fresh review identified moved instructions, null input signatures, encoded source paths, SARIF message braces and checkout-controlled temporary filenames. Exact instruction content is compared as a multiset so reordering the same rows does not open new findings. Tests exercise skipped lint, count-only 2.0 inputs, UTF-16 columns and CR line breaks. The code-review pass also identified the default upload permission. The simplify pass raised a possible runtime dependency, ruled out by invoking the CLI in a checkout without installed packages.

The integrated full check passed 95 tests, the OASIS schema gate, all 21 corpus circuits, and the packaged extension on VS Code 1.149.0. The hosted workflow will exercise the pinned GitHub upload actions on main.

## 2026-12-04 · Accepted findings

The configuration design pass checked the OASIS sidecar-suppression rules and CLI, agent and editor consumers. Each project uses one declarative policy. Raw version 1 evidence is preserved, while the gate compares active finding sets so an instruction that loses its acceptance becomes actionable. Stale messages identify their artifact and require a complete decode. The host investigation verified the workspace FS, watcher and diagnostic APIs in VS Code 1.85. The webview's accepted status now uses the theme foreground after a Light+ contrast measurement. [SARIF external suppressions](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html#_Toc141790983) · [VS Code 1.85 declarations](https://github.com/microsoft/vscode/blob/1.85.0/src/vscode-dts/vscode.d.ts)

GitHub's circuit-review run for `48a18db` completed successfully. The downloaded bundle contained valid SARIF with no alerts and a Markdown report showing five instructions dropping to four. The corpus now checks the default CI rules on a formatting-only rebuild of every labeled circuit. [Hosted run](https://github.com/Minhcardanian/cirsie/actions/runs/47338074596)

The fresh review reproduced two stale selectors with the same rule code and a zero-change MCP query that hid stale entries. SARIF and the Markdown summary now name the selector, and MCP reports independent per-side totals. The code-review and simplify passes also prompted shared UTF-8 config decoding and a check that both JSON front ends preserve version 1 evidence. Config creation, edits, deletion and source locations passed in the installed extension on VS Code 1.85.0. The full suite exercises 99 unit tests and all 21 corpus circuits.

## 2026-12-04 · Compact source

The compiler investigation checked the pinned printer and a two-file Compact build with source maps enabled. The map targets `contract/index.js` and lists both source files. The artifact has no source ranges, and the numeric suffix on a name is a compiler identifier. The navigation design therefore keeps exact Problems locations in ZKIR and labels every Compact jump approximate. Upstream question for the compiler maintainers: could a versioned sidecar identify spans for each ZKIR input and instruction, including inlined calls? [Pinned ZKIR printer](https://github.com/LFDT-Minokawa/compact/blob/7fa3a117c5e7efe9d2c51da04263e5f0b3509144/compiler/zkir-v3-passes/print-zkir-v3.ss#L29-L78) · [JavaScript map writer](https://github.com/LFDT-Minokawa/compact/blob/7fa3a117c5e7efe9d2c51da04263e5f0b3509144/compiler/sourcemaps.ss#L384-L395)

The editor design pass exercised bounded workspace search, open buffers, duplicate declarations, equal-ranked files and stale graph interactions with a remote multi-root fixture. The visual review inspected the source action in both VS Code themes at wide and narrow widths. The range is recalculated on click and the exact artifact is available when the source cannot be matched.

Fresh review found a stale native Problems link after an unsaved text edit, standalone findings without an artifact action, and separately exported or non-ASCII Compact identifiers. Buffer edits now refresh related diagnostics, and clicks rank current buffers. Input and instruction findings can open the exact artifact when source is unavailable. The simplify pass identified repeated buffer checks. The full run passed 105 tests. With the extension installed and the workspace open, compiling the README case and selecting `second` took 4.4 seconds on VS Code 1.85.0 and 2.5 seconds on 1.149.0 in the automated walkthrough.

## 2026-12-04 · Claude Code and MCP

The plugin research pass installed the local marketplace with Claude Code 2.1.332, inspected its physical cache and connected the stdio server from a separate contract workspace. The validator now exercises this installation, its review skill and all six tools. Cirsie-owned code uses Apache-2.0. Third-party examples and schemas retain their notices. [Plugin manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference)

The protocol design pass checked the July 2026 schema and legacy revisions. Discovery and the tool list advertise cache hints. March 2025 clients can send JSON-RPC batches after initialization. Tool results have bounded previews. Tests instrument the parser and cover repeated and simultaneous calls, errors, changed policy and a same-size rebuild with preserved timestamps. The server exposes tools only. A path-based summary is already available through `analyze_zkir`, and the plugin skill supplies the review prompt. [MCP tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [Caching](https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching)

The fresh review exercised a 215-reader trace and caught a shortened edge list pointing outside the returned nodes. Previews now keep endpoints together, report totals and flag truncation. Older clients receive the argument-error channel specified for their revision. The installed skill invokes its own copy of the CLI. Code-review and simplify also checked cache immutability against an edited/deleted policy and malformed tool arguments. The full run passed 115 tests, a physical plugin installation with six tool calls, all 21 corpus circuits and the packaged editor smoke.

## 2026-12-04 · Upstream schema changes

The Rust-source investigation compared four historical layouts against their independent pins. The stable 3.2.1 loader supports a 3.2 document using the same 47 instruction shapes and an explicit output signature. Its own JSON test now covers the decoder. Compact 0.37.0 still produced 3.1 for a compiled sample. The 4.0 release candidate has a different schema and remains unsupported. [3.2 loader](https://github.com/midnightntwrk/midnight-zkir/blob/7a51b3385bbf4bce3604df87a7c70867c9ab43c0/zkir/src/ir.rs#L1313-L1326) · [ZKIR releases](https://github.com/midnightntwrk/midnight-zkir/releases)

The workflow design pass checked both the literal upstream main branch and the active v3 development branch. Historical main has 42 opcodes. Its separate pin prevents its older field set from being reported as a stable regression. The watcher checks names and field types, cardinality and declared serde attributes. Unsupported syntax or a failed fetch stops that branch's check before issue creation. The offline tests exercise drift, parse errors, transient responses and deduplication with open or closed issues.

Fresh review found that two versions of a new opcode could produce identical issue fingerprints. Reports now include canonical field shapes, and equivalent standard-library paths and decimal lengths compare equally. Both live branch checks reported zero drift. The full run passed 132 tests, including the official 3.2 fixture and watcher scenarios.

The scheduled watcher runs Mondays at 05:23 UTC. Its first hosted manual run completed both upstream branch checks successfully. [Hosted schema check](https://github.com/Minhcardanian/cirsie/actions/runs/47343112876)

## 2026-12-04 · Daily debugging and release preparation

The graph and performance investigations exercised dead-end paths, instruction navigation and the host's serialized payload. The largest official corpus circuit, `claimFees`, contains 89 instructions and 34 edges. Chromium's 95th-percentile time from selection to the next frame measured 23.0 ms at 1200 × 900 and 22.5 ms at 375 × 800. The viewport mounted at most 26 and eight instruction rows respectively. Larger synthetic circuits remain separate stress cases. [Benchmark scope and results](../README.md#performance)

The independent reviewer reproduced a stale explanation after following a comparison link on the same side. The graph now returns to the selected instruction's one-hop view and a regression test exercises that transition. Browser interaction checks also followed a candidate link, explained a detached witness and returned to one hop from the findings list. The code review also identified a reload that retained a slice root beyond the end of a shortened circuit. A regression test checks the slice after that reload. The simplify review questioned the priority of input and instruction subjects. The lint producer assigns exactly one of them to each finding. The UI audit prompted changes to label matching and text contrast. Rechecks found zero automated WCAG 2.1 A/AA violations on the tested wide and narrow browser screens and both editor themes.

The distribution pass prepared the 0.5.0 VSIX and a separately installable CLI. The offline package test exercises analysis, SARIF and MCP from a clean consumer directory. The listing preview uses two local screenshots. Publication and a real publisher ID remain with the owner. [Changelog](../CHANGELOG.md) · [Marketplace listing](MARKETPLACE.md)
