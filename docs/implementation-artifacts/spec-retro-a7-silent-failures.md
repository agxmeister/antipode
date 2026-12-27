---
title: 'Retro A7: failures the Owner must see stop being log-only'
type: 'bugfix'
created: '2026-12-27'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Epic 1 retro, Pattern divergence [high] and action A7. Several failures reach only the log, against AGENTS.md and spine Errors ("a failure the Owner must see becomes an `outbox` notice, never only a log line"). A failed effect is terminal and never re-read: its card or notice never arrives. A pushed inbox file that fails to import is retried on every scan, forever, in silence. A Recipe that no longer reads or validates at `main` silently gives drafts no Evidence kinds and Stages default kinds and no Demo. A failed `stage_failed` or result write leaves the Task stalled until a restart. A persistently failing fetch or scheduler step goes unseen.

**Approach:** One silent `failure` notice kind, queued once per cause wherever a failure needs the Owner. Every other listed site is recorded here as retried and harmless, with its evidence.

**Decisions (Owner, 2026-12-27):**
- Copy: the proposed lines below are used now and recorded as a deviation for A4's `bmad-correct-course`. Task: `⚠️ #${id} ${what}: ${reason}`. Project: `⚠️ ${what}: ${reason}`. `${what}` is `couldn't ${action}` for a failed effect, `couldn't import ${path}`, `Recipe unreadable at ${sha7}, using defaults`, or `Stage result not recorded · restart Antipode to recover`.
- Scheduler faults raise a desktop alert through `Alerter`, once per step and error, and again only after that step has succeeded. Title `Antipode scheduler failing`, body `${step} failed: ${error}. antipod.log has details.`
- One spec for all the sites.
- A fetch that keeps failing is deferred: it needs a new config key, which goes through correct-course (`deferred-work.md`). `inbox_fetch_failed` and `main_sync_failed` stay log-only here.

</frozen-after-approval>

## Boundaries & Constraints

**Always:**
- A failure notice is a `notify` effect (AD-3) in the Coordinator's transaction, never a direct outbox write from `src/app/`. It is queued at most once per cause key, as `notifyOnce` does.
- A failure notice is silent. The spine AD-10 list of loud kinds is closed, and this spec does not change it.
- The failed effect of a `notify` with `notice_kind: failure` queues nothing more (no loop).

**Never:**
- Retrying failed effects, or changing what each failing operation does. This spec only makes failures visible.
- Editing SPEC, spine, EXPERIENCE, DESIGN or config-defaults. New copy is recorded in this spec as a deviation, for A4's `bmad-correct-course`.

## Site Verdicts

| Site | Verdict | Evidence |
|---|---|---|
| `effect_failed` (`effects.ts:124-137`) | notice: Task if `row.task_id`, else the effect's `project_id`; key `effect:<effect_id>` | only `pendingEffects` is replayed; `latestNotify` matches any status, so a failed notice is never re-queued |
| `inbox_import_failed` (`intake.ts:520`) | notice, Project; key `inbox:<path>:<blob_sha>` | the `(path, blob_sha)` is never recorded |
| Recipe read in `intake.ts` `#evidenceKinds` and `stages.ts` `#recipe` | notice, Project or Task; key `recipe:<sha>` | fallbacks to `[]` or default kinds and no Demo are silent |
| Recipe read in `integration.ts` `#recipe`, `test-step.ts` | harmless | fails safe: test step forced, release left to `steps.run` |
| `stage_result_failed` (`stages.ts:274`), `integration_fail_failed` (`integration.ts:118`), `test_step_*_failed` (`test-step.ts:108,112`) | notice, Task; key `stalled:<stage_id>` | the Stage stays `running` with no process until restart (`recovery.ts`) |
| `release_fail_failed` (`integration.ts:224`) | notice, Task; same key | the Task rests in `merged` with no outcome |
| `stage_started_failed` (`stages.ts:241`) | harmless | the result still applies (`transitions.ts` accepts results from `starting`) |
| `approve_fetch_failed` (`intake.ts:685`) | harmless | the Branch is rebased onto a freshly fetched `origin/main` at Integration (A2) |
| `inbox_fetch_failed`, `main_sync_failed` (`intake.ts:498,504`) | deferred (config key) | retried every `git.fetch_interval_ms` |
| `scheduler_step_failed`, `scheduler_tick_failed` (`scheduler.ts:200,204`) | desktop alert | retried every tick; no Task or chat in scope |
| `recipe_name_changed` (`registration.ts:181`) | harmless | the registered name is kept by design (AD-5) and registration succeeds |

## Code Map

- `src/core/coordinator/coordinator.ts:700` `notifyOnce`: Task-bound only. Add a Project-level sibling with the same dedup (by `project_id`, `notice_kind`, `payload.key`).
- `src/core/coordinator/effects.ts:121-137` `#runOne`: the two `effect_failed` branches call an injected `onFailed(row, message)`.
- `src/adapters/telegram/messenger.ts:236` `notify`: routes `project_id` without a Task already. Register the `failure` renderer in `#notices`.
- `src/adapters/telegram/cards/`: new `failure.ts`, modelled on `delivery-failed.ts`. The notice kind constant goes next to the others.
- `src/app/intake.ts:207-218, 497-522`, `src/app/stages.ts:240-277, 422-443`, `src/app/integration.ts:117-119, 222-224`, `src/app/test-step.ts:95-112`: call sites.
- `src/adapters/sqlite/store.ts:396` `latestNotify`: add a Project-keyed twin (`task_id IS NULL`, `$.project_id`).
- `src/core/coordinator/scheduler.ts:195-206`: the step and tick catches; `src/core/ports/alerter.ts` (widen its doc); `src/app/daemon.ts:232` already builds the `Alerter`.
- Tests: `test/core/coordinator/effects.test.ts`, `test/app/intake.test.ts`, `test/app/stages.test.ts`, `test/app/integration.test.ts`, `test/app/test-step.test.ts`, `test/adapters/telegram/cards.test.ts`.

## Tasks & Acceptance

**Execution:**
- [ ] `src/adapters/sqlite/store.ts`, `src/core/coordinator/coordinator.ts` -- `notifyProjectOnce(projectId, kind, key, payload)` with the same dedup as `notifyOnce` -- Project-level notices have no Task
- [ ] `src/core/coordinator/effects.ts`, `src/app/daemon.ts` -- an `onFailed(row, error)` option, called on both `effect_failed` branches; the daemon queues `failure` (key `effect:<effect_id>`, Task or Project), skipping a failed `failure` notify -- failed effects are terminal
- [ ] `src/adapters/telegram/cards/failure.ts`, `messenger.ts` -- render and register `failure`, silent -- the copy above
- [ ] `src/app/intake.ts` -- `inbox_import_failed` queues `failure` (key `inbox:<path>:<blob_sha>`); `#evidenceKinds` returns its reason and the scan queues the Recipe notice (key `recipe:<sha>`) -- silent retries and defaults
- [ ] `src/app/stages.ts` -- `#recipe` failure queues the same `recipe:<sha>` notice; `stage_result_failed` queues the stalled notice (key `stalled:<stage_id>`)
- [ ] `src/app/integration.ts`, `src/app/test-step.ts` -- the `*_fail_failed` and `test_step_*_failed` catches queue the stalled notice
- [ ] `src/core/coordinator/scheduler.ts` -- optional `Alerter`; alert once per step and error, cleared when the step succeeds -- no chat in scope
- [ ] `docs/implementation-artifacts/deferred-work.md` -- the fetch-failure notice and its config key
- [ ] Tests -- one per row of the matrix below

**Acceptance Criteria:**
- Given an effect handler that throws, when the executor runs it, then the row is `failed` and one silent `failure` notice names the action and the error; running another failed effect of the same Task queues its own.
- Given a `failure` notify whose renderer throws, when it fails, then nothing more is queued.
- Given an inbox file whose import throws, when two scans run, then one notice is sent.
- Given a Recipe at `main` that no longer validates, when a scan and a Stage both read it, then one notice is sent for that sha.
- Given a `stage_failed` apply that throws, then the Task gets one stalled notice for that Stage.
- Given a scheduler step that throws on three ticks, then one desktop alert is raised; after a passing tick and a new throw, a second one.

## Implementation Notes

## Spec Change Log

## Design Notes

- `notice` dedup lives in the `effects` table, as for `notifyOnce`, so it survives restarts. The scheduler's alert dedup is in memory: a restart may alert once more, which is acceptable for a desktop alert.
- A notice from inside a failed DB write may fail too. Each call site catches and logs it, so a failing notice never masks the original error.
- `${action}` for a failed effect: `notify` → `send ${notice_kind words}` (e.g. `send review card`); `start_stage` → `start the ${role} Stage`; any other kind → its words (`prepare branch`, `commit contract`).

## Verification

**Commands:**
- `pnpm verify` -- expected: exit 0

## Review Triage Log
