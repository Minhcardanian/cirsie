# Midnight example contracts

These five complete contracts cover 14 proof-generating entry points. The source review expects zero structural findings in every emitted artifact. The selection includes arithmetic, a checked witness, opaque data, conditional writes, membership tests and ledger transfers. It represents one compiler and a small set of applications.

| Contract and pinned source | Expected data flow |
| --- | --- |
| [Calculator](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/examples/calculator/contract/calculator.compact) | All five operations store their result. Division also checks the witness-supplied quotient and remainder against both arguments. |
| [Counter template](https://github.com/midnightntwrk/example-counter/blob/273f083ab36a52407f16ec9a9796d902226e05d6/contract/src/counter.compact) | `increment` has no arguments or witnesses. Its one action advances the ledger counter. |
| [Hello World](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/examples/hello-world/contract/hello-world.compact) | `storeMessage` writes the disclosed input to the ledger. |
| [Leaderboard](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/examples/leaderboard/contract/leaderboard.compact) | `submitScore` uses the score, name-selection flag and witness values to populate a map. `verifyOwnership` looks up the supplied entry and asserts equality against the owner's hash. |
| [Private Party](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/examples/private-party/contract/private-party.compact) | `rsvp` and `checkIn` use the address and secret to check membership. `startParty`, `closeEntry` and `claimFees` check the organizer's key. `claimFees` also sends the computed balance to the supplied address. |

The filenames in `cases.json` enumerate every `.zkir` file that Compact 0.36.1 emits for these contracts with `--skip-zk`. The compiler marks Leaderboard's additional exported helper `ownerCommitment` as `pure: true` and `proof: false` in `compiler/contract-info.json`. It produces no standalone artifact for that helper.

The four current DApp examples use the compiler pinned in Midnight's [toolchain manifest](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/toolchain.json). The archived Counter [DApp template](https://github.com/midnightntwrk/example-counter/blob/273f083ab36a52407f16ec9a9796d902226e05d6/README.md) accepts language versions from 0.20 onwards.

All five source files are unmodified. Their repositories distribute them under Apache License 2.0. The included `LICENSE` is byte-identical to the licenses in both pinned revisions, and the source files retain their upstream notices. [Midnight examples license](https://github.com/midnightntwrk/midnight-examples/blob/6d2a0e299d5ee394aff25b40fc8d755580518565/LICENSE) · [Counter template license](https://github.com/midnightntwrk/example-counter/blob/273f083ab36a52407f16ec9a9796d902226e05d6/LICENSE)
