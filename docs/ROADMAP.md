# Cirsie roadmap

Cirsie inspects the structure of compiled Midnight circuits. Claims about proof validity, semantic equivalence or proving cost need evidence beyond the decoded graph. Publishing to a marketplace or registry needs the owner's approval.

| Milestone | Status | Acceptance evidence |
| --- | --- | --- |
| M1 · Lint corpus | Done | Real and seeded circuits compiled from source. Every circuit decodes completely, and findings match exact subjects. |
| M2 · CI | Done | SARIF validated against the 2.1.0 schema. |
| M3 · Accepted findings | Done | Scoped exceptions with reasons in the CLI, MCP and editor. Suppressions are kept in SARIF, and stale entries are reported. |
| M4 · Compact source | Done | Approximate source jumps, kept separate from the exact ZKIR locations. |
| M5 · Agent tools | Done | Content-aware MCP cache, version negotiation and an installed Claude Code plugin. |
| M6 · Schema changes | Done | A comparison with upstream reports drift. |
| M7 · Daily use and release | Done | Graph navigation, explanations and benchmarks. Both themes and widths checked, and 0.5.0 packages prepared. |
| M8 · Scale | Done | 1,152 public artifacts decoded, and a 732-instruction circuit added to the corpus and benchmarked. |
| M9 · Circuit size | Done | k read from v6 and v7 verifier keys and cross-checked against each toolchain's ZKIR tool. |
| M10 · Formal uniqueness | Declined | See 2026-12-06. |
| M11 · Large circuits | Done | Opt-in limits up to 500,000 instructions (CLI) and 100,000 (editor), measured on real circuits. |
| M12 · Native engine | Done | The CLI's analysis in Rust, byte for byte equal to the JavaScript core. |

## Log

**2026-12-04 · Corpus, CI and acceptances.**
- Official Midnight contracts were vendored at pinned commits and checked byte for byte. Seven seeded cases each have a repaired control that compiles with no findings.
- The compiler can discard an expression while keeping its unused argument, and an output or `impact` anchors a value without an assertion.
- Lint is skipped on any partial decode.
- SARIF was validated against the OASIS errata schema. Hosted run [47338074596](https://github.com/Minhcardanian/cirsie/actions/runs/47338074596) produced a valid report.
- The gate compares active findings as a multiset, so reordered rows do not count as new findings.

**2026-12-04 · Compact source.**
- ZKIR carries no source ranges, and the numeric suffix on a name is a compiler identifier. Every Compact jump is therefore labelled approximate. [ZKIR printer](https://github.com/LFDT-Minokawa/compact/blob/7fa3a117c5e7efe9d2c51da04263e5f0b3509144/compiler/zkir-v3-passes/print-zkir-v3.ss#L29-L78)
- Open question for the compiler team: could a versioned sidecar file give source spans for each input and instruction?
- The README walkthrough takes 2.5 s on VS Code 1.149.0, from compiling to selecting the source.

**2026-12-04 · MCP and plugin.**
- The local plugin was installed with Claude Code 2.1.332 and all six tools were called through stdio.
- Trace previews keep each edge's endpoints together and report totals.
- The cache is checked against edited and deleted config files.

**2026-12-04 · Upstream schema.**
- The stable 3.2.1 loader uses the same 47 instructions as 3.1.
- The 4.0 release candidate changes the schema and is not supported.
- The watcher keeps separate pins for upstream `main` (42 opcodes) and `zkir-v3`. Hosted run [47343112876](https://github.com/Minhcardanian/cirsie/actions/runs/47343112876) passed.

**2026-12-04 · Release preparation.**
- Graph, explanation and keyboard work, with zero automated WCAG 2.1 A/AA violations in both themes at wide and narrow widths.
- A 0.5.0 VSIX and a standalone CLI were prepared. The publisher ID is still the owner's to set.

**2026-12-06 · Scale.**
- Compact 0.36.1 and 0.37.0 compiled 217 public contracts into 1,152 ZKIR 3.1 artifacts.
- The only artifact that failed to decode was `vector_to_bytes`, whose single `impact` has 2,051 operands. The per-instruction limits were raised to 65,536 entries and 1 MiB.
- The corpus now uses Compact 0.37.0, with 42 circuits including Midnight's voting example and OpenZeppelin contracts at [`a33034c`](https://github.com/OpenZeppelin/compact-contracts/tree/a33034ccdd4b2f0495afa7ea475039e26a2b54e0).
- Findings in the wider sample were checked against their source, and none was a false positive.

**2026-12-06 · Circuit size.**
- Key generation picks k with `optimal_k` in midnight-zk-stdlib 2.4.0. The verifier key stores k at byte 46 and again at byte 52.
- All 20 keys sampled (14 from 0.36.1, 6 from 0.37.0) agreed with `zkir-v3 mock-compile`.
- k cannot be derived from opcodes, because lookup tables and enabled chips set the size. The calculator's `divide` has 90 rows and still needs k = 9. [k selection](https://github.com/midnightntwrk/midnight-zkir/blob/7a51b3385bbf4bce3604df87a7c70867c9ab43c0/zkir/src/ir.rs#L107-L109)

**2026-12-06 · Formal uniqueness, declined.**
- Picus accepts only Circom, R1CS and SR1CS, and was last updated in March 2024. halo2-analyzer needs an instrumented Rust circuit. Ecne is unmaintained.
- A cvc5 1.4.2 encoding over the BLS12-381 scalar field timed out on 16- and 32-bit decompositions, which real contracts use widely. Its finite-field build is GPL-licensed.
- At the ZKIR level the property says nothing new. Each result is determined by its operands, and inputs and witnesses are free by design. Under-constraint bugs that matter sit in the halo2 gadgets below ZKIR.
- Possible later: a short-timeout check of whether any arithmetic constraint restricts one flagged witness. [Picus](https://github.com/Veridise/Picus) · [cvc5](https://github.com/cvc5/cvc5/releases/tag/cvc5-1.4.2)

**2026-12-07 · GitHub Actions removed.**
- The owner removed `action.yml` and both workflows, the circuit review and the weekly upstream-schema watcher.
- CI gating is now `cirsie diff --fail-on` in any pipeline, and the schema watcher runs on demand with `node scripts/watch-upstream-schema.mjs`.

**2026-12-07 · Application survey and large circuits.**
- 39 contracts from 10 Midnight application repositories compiled to 270 artifacts. All 266 within the limits decoded completely. The only findings were 2 compiler-dead-code notes in OpenZeppelin's confidential token. The Midnight infrastructure repositories surveyed contain no Compact.
- Passport's variable WebAuthn probes have about 400,000 instructions. Opt-in limits now open them. A profile showed per-instruction schema parsing, JSON encoding for size checks, a second `JSON.parse` for hashing and per-character regexes in `locate`. Fixing these cut analysis from 9.3 s to 5.5 s (interleaved medians of five runs) with byte-identical output on 280 artifacts.
- The editor sends the whole graph to its view. At 200,000 instructions that message is 86 MB and headless Chromium failed, so the editor ceiling is 100,000.
- v6 verifier keys (midnight-zk-stdlib 1.x, Compact 0.30 and 0.31) store k once, at byte 50, after a fixed 12-byte architecture. All 16 sampled keys agreed with `zkir mock-compile`. [stdlib 1.3.0 writer](https://github.com/midnightntwrk/midnight-zk/blob/369fa9d0553280daee9016b86004caea80ee6259/zk_stdlib/src/lib.rs#L1322-L1330)
- The corpus gained Midnight's NFT contracts (Apache-2.0) and OpenZeppelin's confidential token. Midnight DID does not compile with 0.37.0, and Kitties is GPL-3.0, so both stay out.

**2026-12-07 · Native engine.**
- A WebAssembly core was rejected after measurement. The extension and MCP server need JavaScript objects, and on the 407,311-instruction probe the result is 156 MB of JSON that took 8.5 s to parse back, longer than the whole JavaScript analysis.
- The engine instead serves the CLI, where large circuits are opened. It decodes, lints, locates, hashes, compares and traces in Rust, and returns the graph as JSON that the CLI writes to stdout without parsing. Hashing and locating run on their own threads.
- Its JSON layer follows JavaScript rules: key order with integer keys first, the last value of a repeated key, number formatting, and escapes for lone surrogates. Every CLI mode gave byte-identical stdout, stderr and exit codes on 285 artifacts (1,630 commands) and on the four probes, including diffs.
- The extension's editor stays on the JavaScript core. Its limit is the size of the graph message, not decoding.

**2026-12-08 · Functional core.**
- The CLI and the extension read verifier keys differently (only one capped the size, only the other rejected a folder). Key reading, applying `.cirsie.json` and the circuit size, and the edge index now each have one pure implementation in the core.
- The extension's 1,170-line `activate` became one immutable state value changed by events, with the views, source lookup and file reading in separate modules. CLI commands return their output as data. CLI output stayed byte-identical with and without the engine, and lint time was unchanged.
