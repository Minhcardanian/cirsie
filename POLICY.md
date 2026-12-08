# Project policy

These rules apply to people and AI agents alike. If a rule and the code disagree, fix one of them in the same change.

## 1. Where each fact lives

Every fact has one home. Other files link to that home instead of repeating it.

| Fact | Home |
| --- | --- |
| What Cirsie does, commands, settings, limits, measured performance | `README.md` |
| Store listing text (short, links to the README for details) | `docs/MARKETPLACE.md` |
| What changed in each release, written for users | `CHANGELOG.md` |
| Milestones, decisions, research evidence, declined ideas | `docs/ROADMAP.md` |
| Sources, pins and licences of the corpus contracts | `tests/corpus/upstream/README.md` |
| Fixture provenance | `tests/fixtures/UPSTREAM.md` |
| Opcodes and fields of each ZKIR layout | `tests/fixtures/schema-reference.json` |
| Expected lint findings for the corpus | `tests/corpus/upstream/cases.json` |
| Agent review workflow | `skills/cirsie-review/SKILL.md` |
| Rules for working in this repository | `POLICY.md` (this file) |

- **Links go one way.** A summary links to its details, and the details never link back. The README links to the roadmap, and the roadmap links to sources and runs.
- **Current behavior goes in the README. History goes in the roadmap.** The README never says what a feature used to do. The roadmap never documents how to use a feature.
- **Data over prose.** When a fact lives in a data file such as `cases.json` or `schema-reference.json`, the prose quotes the result and links to that file. Never keep a second hand-written copy of the data.

## 2. Writing documentation

**Language**
- Use plain English. Keep sentences short and in the active voice, and address the reader as "you".
- Use no em dashes. Use a full stop, a comma, a colon or parentheses instead.
- Name UI commands exactly as VS Code shows them, in bold: **ZKIR Explorer: Open Baseline**. Put code, paths, flags and identifiers in backticks.
- Write "Cirsie". Use "the extension" only when the CLI does not do the same thing.

**Claims**
- Only claim what Cirsie checks. Cirsie is structural. It does not verify proofs, check semantic equivalence or estimate proving cost. Do not write wording that suggests otherwise.
- Every number names its source. For a measurement, give the machine, the runtime versions, the statistic (median, p95) and the command to reproduce it. For a count, name what was counted and the compiler version.
- Pin upstream links to a commit SHA, not a branch. Give tools and compilers exact versions, such as Compact 0.37.0.
- Mark accuracy figures as covering only the cases measured. Do not extend them to other compilers or contracts.
- Call lint findings "findings" or "review candidates", never "bugs".

**Shape and size**
- Lead with the task the reader came to do. Background comes after it, briefly.
- Use a table for three or more parallel items, a list for steps and prose for reasoning.
- Put a link at the end of the paragraph it supports, in the form `[Short name](url)`.
- Keep `README.md` under 2,500 words, every other doc under 200 lines and `docs/MARKETPLACE.md` under one screen. Split or cut before going over.
- Write each `CHANGELOG.md` entry as one user-facing sentence that starts with a verb. Leave out internal refactors.
- Give each `docs/ROADMAP.md` log entry a date and a title. Keep the decision and its evidence, and cut the narration of how the work went.

## 3. Code comments

- **Explain why, not what.** A comment covers an invariant, a reason, a trade-off or an external fact the code relies on. If the code already says it, delete the comment. Most functions need none.
- **Cite external facts.** When code relies on an upstream format or behavior, name the source and version in the comment, for example the verifier key layout in `src/keys.js`.
- **Module header.** A module with a non-obvious contract opens with 1 to 4 lines on what it does and what it deliberately does not do. See `src/lint.js`.
- **JSDoc for shared shapes.** Use `@typedef` for objects that cross module boundaries, and a one-line `/** ... */` on an exported function whose name does not say enough. Keep the types accurate; `main.tsx` relies on them.
- Write comments as full sentences under 120 columns, in the documentation's style.
- Commit no commented-out code and no `TODO` or `FIXME`. Record future work in `docs/ROADMAP.md`.
- **A test comment** says what real situation the test protects against, for example "A key left over from an older build must not pass the gate".
- **When the code changes, update or delete its comments in the same change.** A wrong comment is worse than none.

## 4. Coding conventions

**Layout and modules**
- Code is ES modules (`.js` in `src/`, `.mjs` in `scripts/` and `tests/`). Use `.cjs` only where VS Code requires CommonJS: `extension/*.cjs` and `tests/vscode-smoke.cjs`.
- The analysis core in `src/` (parser, analysis, compare, lint, trace, keys, config, schema, locate) also runs in the browser preview and the extension worker, so it must not import Node built-ins. Node access lives only in the Node-side modules `cli.js`, `mcp.js`, `sarif.js` and `artifact-cache.js`, and in `*-node.js` companions such as `keys-node.js` and `config-node.js`.
- The CLI and MCP server run from a clone with no `npm install`. Add no runtime dependencies to `src/`, `bin/` or `extension/`. Dev dependencies are allowed for build and test.
- The native engine in `engine/` is Rust with no dependencies. It is optional, so the JavaScript core stays complete and is the reference. Any change to decoding, lint, locations, hashing, comparison or trace goes into both, and `tests/engine.test.mjs` must still find their output byte for byte equal. `engine/src/schema.rs` is generated by `scripts/engine-schema.mjs`; edit `src/schema.js` instead.
- File names are lowercase-with-hyphens. Functions and variables are camelCase. Constants exported as configuration are camelCase objects, such as `limits`.
- When the extension imports a new module, add it to `.vscodeignore`. The VSIX contents check fails otherwise.

**Style** (follow the surrounding code; there is no formatter)
- Indent with 2 spaces. Use single quotes, semicolons, and no spaces inside braces (`{a, b}`).
- Keep new lines under about 140 characters. Do not reflow existing code just for length.
- Prefer `const`, arrow functions for small helpers, early returns, and `??` or `?.` over nested conditions.
- **Functional core, imperative shell.** Logic is pure functions from data to data; local mutation inside one is fine. I/O lives in thin shells: `runCli` (each command returns an `Outcome` to print), `mcp.js`, `*-node.js` and the extension's `activate`. A file reader gathers facts and hands them to one pure function in the core, as `readProvingSize` does with `provingSizeFrom`, so every surface gives the same answer. Shared data has one helper, such as `connections(edges)` and `withContext`.
- **Extension state is one immutable value**, changed only by events through `update` in `extension/session.cjs`. The views compute what they show from it.

**Behavior rules**
- **Read facts, never guess.** When a value cannot be read exactly, report it as unknown or unreadable with a reason. Never estimate it. See `readVerifierKey`.
- **Bound every input.** Untrusted files are capped in size, count and depth (see `limits` in `src/parser.js`). A new reader needs its own cap.
- **Fail loudly on what is not supported.** Refuse unknown formats and versions with a clear error code. Never decode them on a best-effort basis.
- **Keep interfaces stable.**
  - The JSON export keeps `schema_version` 1 and only gains new fields.
  - CLI exit codes stay 0 (success), 1 (gate matched) and 2 (usage or input error).
  - MCP results stay within their size caps.
  - A change that breaks one of these needs a new version and a CHANGELOG entry.
- **Write user-facing messages** in the same plain style as the docs, and tell the user what to do next. For example: "recompile without --skip-zk".

**Tests**
- Use `node:test` and `node:assert/strict`, with files in `tests/*.test.mjs`.
- Every bug fix comes with a regression test that fails without the fix.
- Test the real surfaces (CLI output, MCP results, sidebar rows through `tests/support/vscode-host.mjs`), not only internal helpers.
- Fixtures come from a real compiler when possible. Record each fixture's origin in `tests/fixtures/UPSTREAM.md` and whitelist it in `.gitignore`. Mark hand-written fixtures `synthetic-`.
- Run `npm run validate` before every commit. Run `npm run validate -- --full` before a release or after changing the parser, lint, corpus or extension.

## 5. Commits and publishing

- **Batch changes into meaningful commits.** Each commit is one coherent change with its tests and docs. Do not make a stream of tiny commits.
- **Subject:** imperative and sentence case, with no trailing full stop, saying what the user gains. For example, "Report circuit size from compiler verifier keys".
- **Body:** explain why the change was made and what evidence supports it. Wrap at about 76 columns.
- **Authorship:** the repository owner is the commit author. When an AI assistant contributed, add a `Co-Authored-By:` trailer. Never make the assistant the author, and never use a placeholder identity.
- **Never commit** `dist/`, `node_modules/`, `*.vsix`, compiled `*.zkir`, `*.prover` or `*.verifier` (except whitelisted fixtures), screenshots, generated reports, logs, `.env` files, or agent notes such as `AGENT_HANDOFF.md`. Release images belong to the GitHub release (see `vsce.baseImagesUrl`). Add new artifact types to `.gitignore` in the change that creates them.
- **Pushing and publishing:**
  - Push only when the owner asks.
  - Force-push only with the owner's explicit approval, using `--force-with-lease`.
  - Publishing to the VS Code Marketplace, Open VSX or npm, and creating releases, needs the owner's approval.
- **Secrets and personal data:** never commit secrets or personal data, and never send them to external services.
