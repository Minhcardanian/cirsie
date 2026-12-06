# Cirsie · ZKIR Explorer

Follow a value from a Midnight circuit input to the instructions that read it. Cirsie opens the `.zkir` JSON produced by the Compact compiler and analyzes it locally in VS Code.

## Open your first circuit

1. Run **ZKIR Explorer: Load Complex Example** from the Command Palette. The bundled circuit opens in the dependency graph.
2. Select a producer or consumer to follow its value. The instruction details show the operands and the original ZKIR.
3. To inspect your own build, run **ZKIR Explorer: Open Baseline** and select a file from its `zkir` directory.

![The dependency graph shows a selected instruction and the values connected to it.](cirsie-graph.png)

## Review a finding

Open **Problems** to see the input or instruction behind each finding. Fully decoded circuits are checked for unused inputs, disconnected witnesses and computations that never reach a constraint, assertion, impact or output. Findings are candidates for a source review. Compact source matches are approximate.

## Compare two builds

Open the first artifact as the baseline, then run **ZKIR Explorer: Compare with Candidate** and select the rebuilt circuit. Compare the opcode counts, inspect changed instructions on either side, or export the comparison as Markdown.

![The comparison shows how instruction counts and opcodes change between two compiled circuits.](cirsie-comparison.png)

Cirsie reports structural changes, and the circuit size k when the compiler has written a verifier key. Proof validity, semantic equivalence and proving time or memory require separate analysis. [Setup, decoder coverage and CLI reference](https://github.com/Minhcardanian/cirsie#readme)
