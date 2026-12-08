# Changelog

## 0.5.0 · Unreleased

- Read the circuit size k from the verifier key that `compact compile` writes, and show it in the sidebar, the CLI, the MCP tools and comparisons. `cirsie diff --fail-on k` fails when the size rises.
- Open artifacts whose instructions carry thousands of operands, such as the `impact` for a `Bytes<1024>` ledger write.
- Check lint against 78 compiled circuits from Compact 0.37.0, including Midnight's NFT contracts and OpenZeppelin's token issuer, ECDSA multisig and confidential token.
- Open circuits above the default 20,000 instructions with `--max-instructions` (up to 500,000) or `zkirExplorer.maxInstructions` (up to 100,000). Large circuits decode about 40% faster.
- Read the circuit size from Compact 0.30 and 0.31 verifier keys (format v6) as well as current ones.
- Report the same circuit size in the CLI, MCP tools and editor for an oversized or non-file verifier key, which each now marks as unreadable. `diff --fail-on k` now fails on such a key instead of passing.
- Analyze, lint, compare and trace large circuits 3.5 to 4.7 times faster in the CLI with the optional native engine (Rust, `engine/`). Its output is byte for byte the same as the JavaScript core's.
- Follow an unconstrained value through the dependency graph, navigate instructions by keyboard, and open a changed instruction from a comparison.
- Open approximate Compact source matches from a finding. The Problems panel retains the precise location in the compiled artifact.
- Record reviewed findings in `.cirsie.json`, including the reason for accepting each finding. Share the policy across the editor, CLI, MCP server and SARIF reports.
- Decode ZKIR 3.2 artifacts, and compare the decoder with upstream opcodes and fields on demand.
- Export lint or diff findings in SARIF 2.1.0.
- Use the standalone `cirsie` CLI and the Claude Code plugin to review compiled circuits. Repeated MCP queries reuse a cached analysis after checking the artifact contents.

## 0.4.0

- Inspect structural lint findings in the dependency view, browser preview and VS Code Problems panel.
- Follow identifiers in compiled artifacts with hover and Go to Definition. The editor reloads artifacts when they change on disk.
- Analyze, lint, trace and compare artifacts from the repository CLI or its read-only MCP server.
