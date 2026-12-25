---
name: no-comments
description: "Audit and strip noise comments from a diff or file set, fix workaround code flagged for refactor, and encode claimed constraints in types, tests, or lints. Use for /no-comments or when cleaning up comments."
disable-model-invocation: true
---

# No comments

Run a fresh-perspective comment audit, delete noise comments, fix accepted refactor flags at the root cause, and encode real constraints in code instead of prose.

## Scope

Use the caller's files or diff. Otherwise use the current diff against the base branch, default `main`, including the working tree.

## Keep list

Only these comments survive:

- Legal or license headers.
- Non-obvious behavior forced by an external dependency, compiler, OS, vendor, or protocol that Bloody cannot reshape (for example a Blood compiler constraint, `wgpu-native` quirk, or `inotify`/`kqueue`/`ReadDirectoryChangesW` kernel behavior). Surprises in our own code do not qualify: delete the comment and flag the exact symbol `MUST KILL` for rename, extract, type enforcement, or redesign.
- Lint or compiler warning suppressions (`#pragma clang diagnostic`, `blood-lint` overrides) only when the rule is pedantic, style-only, or known faulty. Suppressions hiding correctness or safety bugs die and flag the symbol `MUST KILL`.
- Public API doc comments (`///`) that define a contract not already obvious from the type signature. Private narration `///` comments, section banners (`// ----`), commented-out code, and changelog notes die.
- Issue or RFC links (`anomalyco/blood#...`, `RFC 0001`) that point to a constraint code cannot express.

When uncertain whether a keep rule applies, delete the comment.

## Steps

1. **Run the comment auditor.** Spawn one fresh subagent (`invoke_subagent` with `TypeName: "self"`, `Agent`, `spawn_agent`, or `delegate_task`) with the scope and the keep list above. Instruct it to:
   - Delete every comment in scope outside the keep list (comments only, never edit application code).
   - Trace any `IMPORTANT`, `do not remove`, `TODO`, `fine for now`, or long justification comment by reading nearby callers and `git log -S` before keeping or killing it. Keep it only if it documents a proven live external constraint. If it describes an internal surprise or workaround, delete it and flag the exact symbol `MUST KILL`.
   - Never rewrite a bad comment into a shorter comment.
   - Return only: touched files, deletion count, one-line `MUST KILL` flags naming the exact symbol and reason, and kept comments with their keep-list clause.

2. **Audit the subagent's report and diff.** Reject any application-code edit, out-of-scope edit, keep-list violation, misstated `MUST KILL` reason, or flag that treats kept intentional code as guilty. Restore a deletion only with a specific keep-list clause and scoped proof. Trace any ambiguous `do not remove` or `IMPORTANT` claim via callers or `git log -S` before accepting it. If a keep is refuted or remains ambiguous, delete the comment. If you reject the report, revert its edits and rerun once with the concrete failure named. If a second run fails, leave the failure open and stop.

3. **Fix accepted `MUST KILL` flags.**
   - Fix trivial flags directly: delete dead or legacy paths (per `AGENTS.md` pre-1.0 rule), drop unused parameters, rename unclear symbols, or call the real API.
   - For flags that need a structural change, sketch the smallest root-cause design across the flagged symbols and their immediate callers before editing.
   - Implement the smallest root-cause fix in scope and remove every named workaround. Never bolt on symptom guards or widen scope beyond the fence. If the root cause sits outside the scope, land the smallest in-scope fix and report the remainder open.

4. **Encode constraint comments.** For comments that say `do not remove`, `must stay in sync`, or `do not change order` on internal code, propose the cheapest in-scope enforcement: a Blood type or `linear` handle, a `@derive` compile-time refusal, a `verify.spec` or unit test, or a `blood-lint.json` rule. Wait for approval in interactive runs (or check caller pre-approval in unattended runs). If approved, add the check and delete the comment. Otherwise delete the comment, report the constraint open, and note any out-of-scope follow-up.

5. **Verify and report.** Run `blood check`, `blood test` on affected packages, and `blood lint` on modified paths. Report: deletion count, restored comments, reruns, fixes landed, encoding offers and landed encodings, unenforced constraints, and any remaining open work.
