---
title: 'Retro A8: structural pass before the Android Recipe'
type: 'refactor'
created: '2026-12-30'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
context: ['{project-root}/AGENTS.md', '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md']
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The Stage lifecycle is written three times, the Recipe is read in six places, `errorText` exists in twelve copies, notice kinds live in the state machine (so the Telegram adapter imports the Coordinator layer), and lint catches neither that nor import cycles. Epic 2 would add an emulator on top. Separately, the Implementer can change the contract file with `git rm` or `git mv`, past its `Edit` deny (D-A8).

**Approach:** One shared implementation of each, in the layer that owns it, then lint rules that keep it so. The Owner sees no difference: message copy, Task states, events, effects and rows stay the same. Only log fields and the Implementer's permissions change.

## Boundaries & Constraints

**Always:**
- Each task below is its own commit with the full verification green, so any one can be reverted.
- Existing tests keep their assertions; only imports and constructor arguments may change. A test whose expectation has to change means the task changed behaviour: stop.
- `errorText` returns what the Owner reads today (the message). The error code goes to the log only, as `error_code`, as `daemon.ts` does now.

**Never:**
- No SPEC, spine or UX edit, no migration, no edit of a committed migration.
- Not in scope: splitting `store.ts`, `coordinator.ts`, `daemon.ts` or `intake.ts`; the three kill-escalation copies; moving the card templates that `src/app` calls behind the port; test harness clean-up.

</frozen-after-approval>

## Code Map

- `src/app/stages.ts` -- `Stages`: `#live`, `running`, `stopping`, `cancelStage`, `stop`, the result/fallback chain in `startStage`; from `realPath` on, about 500 lines of brief rendering
- `src/app/integration.ts` -- the same lifecycle in `integrate`; `#releases` is a second map keyed by Task; `#recipe` reads the Recipe
- `src/app/test-step.ts` -- the same lifecycle in `run`; reads the Recipe inline; the doc comment of `TestStep` sits above `stageFailed`
- `src/app/worktree-gate.ts`, `src/app/daemon.ts` -- `WorktreeGate` asks all three handlers for `stopping()` and `cancel_stage` calls all three
- `src/app/recipe-file.ts` -- `readRecipe`, already used by `stages.ts` and `intake.ts`; not by `integration.ts`, `test-step.ts`, `steps.ts`, `registration.ts`
- `src/core/domain/stage.ts` -- `oneLineDetail`, one of three surrogate-safe cuts; `cards/card.ts` has `clip` and `fit`
- `src/core/coordinator/{transitions,scheduler,coordinator}.ts` -- notice-kind constants imported by ten files in `src/adapters/telegram/`
- `src/core/ports/messenger.ts` -- the outbound port; `poller.ts` declares the inbound types nine `src/app` modules import. None of them reads the grammY `message` or `query` fields
- `.dependency-cruiser.cjs`, `test/lint/layering.test.ts`, `test/fixtures/layering/` -- one fixture per rule
- `src/adapters/sqlite/migrations/*.ts` -- each imports its type from `index.ts`, a type-only cycle that cannot be fixed (committed migrations)
- `roles/implementer/permissions.json` -- allows `Bash(git rm:*)` and `Bash(git mv:*)`

## Tasks & Acceptance

**Execution:**
- [ ] `src/core/domain/text.ts` -- add `errorText`, `errorFields` (`error`, and `error_code` of an `AntipodError`), `oneLine`, `cut` (surrogate-safe) and `clip`; replace every local copy; log lines use `errorFields` -- one place each
- [ ] `src/core/domain/notices.ts` -- move every notice kind here with its comment; importers follow -- adapters stop needing the Coordinator
- [ ] `src/core/ports/messenger.ts` -- move `InboundMessage`, `CommandInput`, `CallbackInput`, `CallbackCommand`, `CallbackResult` and the handler types here without grammY fields; move `STATE_WORDS`, `stateToast` and `shownCandidates` to `src/core/domain/` -- `src/app` depends on a port, and a copy change can't change a prompt's candidates
- [ ] `src/app/recipe-file.ts` -- let `readRecipe` say whether the Recipe was missing, unreadable or invalid; use it in `integration.ts`, `test-step.ts`, `steps.ts` and `registration.ts`, keeping each caller's refusal text -- one read
- [ ] `src/app/stage-runs.ts` -- one `StageRuns`: starts background work for a Stage, maps an error to `stage_failed(launch)` and then to the stalled notice, and owns `running`, `stopping`, `cancel`, `stop`; `Stages`, `Integration` (Releases too) and `TestStep` use one shared instance -- `WorktreeGate` and `cancel_stage` ask one object
- [ ] `src/app/briefs.ts` -- move `renderIntakeBrief`, `renderLoopBrief`, `renderBrief`, their types and helpers out of `stages.ts` unchanged
- [ ] `.dependency-cruiser.cjs`, `test/lint/`, fixtures -- add `no-circular` (exempting `migrations/`) and `no-adapter-to-coordinator`; break the remaining cycles by moving the shared symbol down -- the result stays
- [ ] `roles/implementer/permissions.json`, `test/adapters/claude-cli/role-config.test.ts` -- deny `git rm` and `git mv` commands that name `.antipod` -- D-A8

**Acceptance Criteria:**
- Given `src/`, when `pnpm lint` runs, then it passes with both new rules, and each rule's fixture fails naming it.
- Given `src/`, when searched, then `errorText` has one definition, only `recipe-file.ts` reads `RECIPE_FILE`, and no file under `src/adapters/` imports `core/coordinator`.
- Given an `AntipodError` in any handler, when it is logged, then the line has its `error_code`.
- Given the Implementer's materialized permissions, when read, then `git rm` and `git mv` naming `.antipod` are denied and still allowed elsewhere.

## Implementation Notes

## Design Notes

The deny rules match the command text. `git rm -r .` or `git mv` of a parent folder does not name `.antipod` and still passes. That is acceptable: criteria are read from the rows, never from the file (AD-21), and every Implementer launch writes the projection again. A file removed in the last Implementer run stays removed on the Branch.

## Verification

**Commands:**
- `pnpm verify` -- expected: exit 0, no test dropped
