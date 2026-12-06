---
name: cirsie-review
description: Review compiled Midnight ZKIR circuits with Cirsie when inspecting a fresh Compact build, explaining a lint finding, or comparing a candidate circuit with its baseline.
---

# Review a circuit

Use the Cirsie MCP tools with paths to the requested `.zkir` files. Start Claude Code in the contract workspace so relative paths and its `.cirsie.json` resolve there.

## Inspect a fresh build

Call `analyze_zkir` with the artifact path. Record the ZKIR version, decoder status and instruction count. If `provingSize.status` is `read`, report k and its source key; if it is `missing`, say the build was compiled without keys rather than guessing a size. On a partial decode, report the decoder diagnostics and the skipped lint status. On a complete decode, call `lint_zkir` and report each review candidate by code and subject. Distinguish accepted findings from active findings when a workspace policy applies.

## Explain a finding

Use `get_instruction` when the finding includes an instruction index. For a named input, use `find_instructions` with its `identifier` to find its readers. An unused input has no reader to trace. From a reader or a flagged instruction, call `trace_zkir` with `direction: "forward"` to see where its values flow. Use a backward trace to identify the input or instruction that produced an operand. Report the relevant row numbers and explain when a depth or result limit cuts off the trace.

## Review a change

Call `compare_zkir` with baseline and candidate versions of the same circuit. Check decoder coverage on both sides, instruction and opcode deltas, changes to inputs or outputs, new active lint findings and `provingSize.change` when both builds have verifier keys. Each +1 in k doubles the proving domain. Inspect changed instructions on the side where they occur. For a PR gate that fails on new findings or instruction growth above five percent, run the same artifacts through `node "${CLAUDE_PLUGIN_ROOT}/bin/cirsie.mjs" diff baseline.zkir candidate.zkir --fail-on lint,instructions:+5%`. The CLI returns 0 when the gate passes, 1 when a rule matches and 2 for an input or usage error.

Keep conclusions tied to the decoded instructions. Reachability provides structural evidence. Proof validity, equality of program behavior and proving time or memory need independent evidence; k is the only size fact Cirsie reports, and only from a verifier key.
