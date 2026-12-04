# Changelog

## 0.5.0 · Unreleased

- Follow an unconstrained value through the dependency graph, navigate instructions by keyboard, and open a changed instruction from a comparison.
- Open approximate Compact source matches from a finding. The Problems panel retains the precise location in the compiled artifact.
- Record reviewed findings in `.cirsie.json`, including the reason for accepting each finding. Share the policy across the editor, CLI, MCP server and SARIF reports.
- Decode ZKIR 3.2 artifacts and watch upstream opcode and field changes on a weekly schedule.
- Run the circuit comparison gate in GitHub Actions and export lint or diff findings in SARIF 2.1.0.
- Use the standalone `cirsie` CLI and the Claude Code plugin to review compiled circuits. Repeated MCP queries reuse a cached analysis after checking the artifact contents.

## 0.4.0

- Inspect structural lint findings in the dependency view, browser preview and VS Code Problems panel.
- Follow identifiers in compiled artifacts with hover and Go to Definition. The editor reloads artifacts when they change on disk.
- Analyze, lint, trace and compare artifacts from the repository CLI or its read-only MCP server.
