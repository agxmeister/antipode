---
title: 'Read-only commands: /status, /peek, /evidence and /log'
type: 'feature'
created: '2026-12-13'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'd61a33d8bdd216a065beaf38d149fe59fc36d775'
context:
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/DESIGN.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `/status`, `/peek`, `/evidence` and `/log` are in the `/` menu but have no handler, so the Owner cannot list Tasks, look at a running Task, get a past Review back, or read Stage history (CAP-25, CAP-28 Peek and status, CAP-32).

**Approach:** One read-only handler set over the existing Task resolver (reply → `#n` → the single matching Task → `Which Task?` buttons). Each command reads rows and files, queues one silent reply group, and never applies a Coordinator event.

## Boundaries & Constraints

**Always:**
- Targeting as `/cancel` (`resolveTarget`): an unknown number gets `No Task #x in Name.`; with no target, exactly one candidate is used, more get `Which Task?` with one button per candidate (newest first, at most 8). Buttons carry no `states`, so a tap always answers, as a reply to the `Which Task?` message.
- Every reply is silent and answers the command message. Reply kinds never end in `_card`, so none becomes a Task's card.
- `${state}` is always `STATE_WORDS`.
- **`/peek`**: candidates are the Tasks in a Stage state (`implementing`, `testing`, `validating`, `triage`, `evidencing`, `verifying`, `integrating`). None: `Nothing running. Next up: #n` (oldest `queued` of the Project), or `Nothing running.`. A target outside those states: `#n is ${state} — nothing to peek.`. Visual per AD-8: the newest image or video under `ANTIPOD_OUT` of the current Stage's newest step run with mtime over 2 s old, else the newest current Evidence row of the Task, else text only. Caption `${Role} · ${line} · lap ${budget_used}/${budget_limit} · ${n} min`. `Role` is the Stage role capitalized with dashes as spaces. `line` is the first non-empty line of `observe().last_text` (clipped), else the state words. Elapsed comes from `observe`, else from the Stage's `started_at`. A stale `/peek` (`input.stale`) gets no reply. A Peek records nothing.
- **`/status`**: numbered Tasks of the Project, as `${glyph} #n ${title} · ${state}` under bold **Needs you**, **Running**, **Queued** and **Done** (the last 5 by `updated_at`). Empty groups are omitted. A Needs you line links to the Task's latest card (`https://t.me/c/<id>/<msg>`, only for `-100…` chats). No numbered Task: `No Tasks yet. Send a request to start one.`. It ends with `Elsewhere: ${Name} ${n} running · ${Name} idle` over the other bound Projects; the line is omitted when there are none. The text is clipped to 4096.
- **`/evidence`**: candidates are Tasks with `review_round ≥ 1`; none gives `No Evidence yet.`, and a target with round 0 gives `#n has no Evidence yet.`. It resends the current Evidence rows of `review_round` as media (the Review captions), then `reviewCardText` of that round with no buttons and no state line. Kinds `evidence_archive` and `review_archive`, queued as one group.
- **`/log`**: candidates are Tasks with at least one Stage; none gives `No Stage logs yet.`. Title `<b>#n · title</b> · Stage log`, then one line per Stage attempt, oldest first: `${Role} · ${outcome} · ${duration}`. Outcome is `done`, `failed: ${reason}`, `cancelled` or `running`. Duration is `~n min`, `<1 min` under one minute, and elapsed for a running Stage. When the lines overflow, the oldest are dropped behind `… n earlier`. Only files that exist are attached; never a link.

**Never:**
- No Coordinator event, effect or row written (callbacks rows aside); no migration; no Intake run.
- Not `/cost` or `/parked` (stories 1-16, 1-17). No Demo in `/evidence`.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Peek reply | `/peek` replying to #21's card, #21 implementing, newest `out/` png | photo, caption `Implementer · adding fillet · lap 2/5 · 6 min` | — |
| Peek no visuals | as above, no file, no Evidence | same line as text | — |
| Peek not running | `/peek 21`, #21 queued | `#21 is queued — nothing to peek.` | — |
| Peek none | `/peek`, nothing running, #22 queued | `Nothing running. Next up: #22` | — |
| Peek two | `/peek`, #12 and #14 running | `Which Task?` `#12 …` / `#14 …`; tap → peek of that Task | — |
| Peek stale | `/peek` sent >5 min before handling | nothing sent | — |
| Status | #12 in_review, #14 implementing, #15 queued, #9 released; Unity has 1 running | four blocks, #12 linked, `Elsewhere: Unity 1 running` | — |
| Status empty | no numbered Task | `No Tasks yet. Send a request to start one.` | — |
| Evidence | `/evidence 9`, #9 released, round 2 | round-2 media, then the card text with no buttons | — |
| Evidence none | `/evidence 15`, round 0 | `#15 has no Evidence yet.` | — |
| Log | `/log 12` | title, one line per attempt, files attached | missing file → not attached |
| Unknown | `/log 99` | `No Task #99 in Training.` | — |

## Owner decisions (2026-12-13)

- State words: the EXPERIENCE table everywhere, `/status` included (`testing` → `being tested`, `verifying` → `checking Evidence`). The spine AD-3 sentence saying both show as "validating" is stale and goes to `bmad-correct-course`.
- `/log` files: one silent `sendDocument` per existing file, after the text. Each Stage transcript is captioned `${Role} · attempt ${n}`, and each step log `${step} log`.
- `/status` groups:
  - **Needs you**: `awaiting_approval` ❓, `in_review` ❓, `stuck` 🧱, `release_failed` ❌.
  - **Running**: `draft`, the Stage states, `accept_pending`, `integrating` and `merged`, all ⏳.
  - **Queued**: `queued` and `waiting_on_dependencies` ⏳, `paused` ⏸.
  - **Done**: `released` 📦, `cancelled` ❌.
  - `discard_pending` is omitted. Lines are in `task_no` order, except Done, which is newest first.
- Scope kept whole (~2,300 tokens).

</frozen-after-approval>

## Code Map

- `src/app/controls.ts` -- `resolveTarget`, `Target`, the `Controls` command/callback shape and `#text` replies: model the new class on it. Do not change `/cancel` behavior.
- `src/adapters/telegram/cards/controls.ts` -- `candidatesMessage` is hardwired to `PICK_CANCEL`; give it a `command` parameter (default `PICK_CANCEL`). Reuse `shownCandidates`, `candidateLabel`, `controlReply`, `CONTROL_COPY.unknown`.
- `src/adapters/telegram/poller.ts` -- `CommandInput.stale`, `stateToast`; `CallbackCommand` without `states` always runs `handle`.
- `src/adapters/telegram/cards/card.ts` -- `STATE_WORDS`, `textMessage`, `fit`/`clip`/`escapeHtml`, `TEXT_LIMIT`, `CAPTION_LIMIT`.
- `src/adapters/telegram/cards/evidence-media.ts` -- `evidenceMediaDraft`, `evidenceCaption`, `newestEvidenceRound`; `review.ts` `reviewCardText` (exported). Archive drafts reuse them with the new kinds.
- `src/core/domain/evidence.ts` -- `currentRows`, `byCriterion`.
- `src/core/coordinator/transitions.ts` -- `STAGE_ROLES` (Stage states → role); `ACTIVE_STATES` in `domain/task.ts`.
- `Store` -- `tasksInStates(TASK_STATES)` filtered by project, `taskByNo`, `stagesOfTask`, `stepRunsOfStage`, `latestCardOfTask`, `listProjects`, `queuedTasks`. No port change expected.
- `AgentRunner.observe(stageId)` -- `src/app/daemon.ts:283` builds `ClaudeCliRunner` inline; hoist it to a const and pass it to the new class.
- Paths: `data/stages/<stage_id>.jsonl` (`stages.ts:187` `transcriptPath`), `data/steps/<run_id>/out/` and `/log` (`daemon.ts:267`, `evidence.ts:142`).
- `src/app/daemon.ts:239-242` -- register next to `controls`, using `telegram.replyControl`. `COMMAND_MENU` already lists all four commands.
- Tests: `test/app/controls.test.ts` harness (file-backed store, fake clock); `test/adapters/telegram/cards.test.ts` for templates.

## Tasks & Acceptance

**Execution:**
- [x] `src/adapters/telegram/cards/controls.ts` -- `candidatesMessage(tasks, replyTo, env, command)` -- one picker for all commands
- [x] `src/adapters/telegram/cards/read-replies.ts` -- new: kinds, copy and pure renderers for peek, status, evidence archive and log -- spine Messages convention, one template module
- [x] `src/app/read-commands.ts` -- new `ReadCommands` (`commands()`, `callbacks()` for `pick_peek`/`pick_evidence`/`pick_log`): resolution, candidates, Peek visual lookup (fs `stat`), log file existence -- read-only
- [x] `src/app/daemon.ts` -- hoist the runner, construct and register `ReadCommands`
- [x] `test/app/read-commands.test.ts`, `test/adapters/telegram/cards.test.ts` -- one test per matrix row, plus: no `stage_events`/`effects` rows written by any command; archive rows never become `latestCardOfTask`; a Needs you line from a non-`-100` chat has no link; the `/status` text is clipped at 4096

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Evidence | Route |
|---|--------|---------|---------|----------|-------|
| 1 | edge | Reply to an unnumbered draft card renders `#null …` | medium | `resolveTarget` returns any Task of the Project by reply; `#run` uses `task_no as number` | patch |
| 2 | edge, blind | Peek `out/` file not size-checked (0 B, photo >10 MB, video >50 MB) | medium | `#peekVisual` filters only by extension and mtime; the send fails and raises a loud `delivery_failed` | patch |
| 3 | blind | GIF sent via `sendPhoto` | low | `IMAGE_EXTENSIONS` has `gif`; direct deletion | patch |
| 4 | blind | `VISUAL_EVIDENCE` duplicates `PHOTO_KINDS` plus screencast | low | a new photo kind in `evidence-media.ts` would diverge Peek from Review; direct reuse | patch |
| 5 | blind | A clipped `/status` drops `Elsewhere:` | low | spec: "It ends with `Elsewhere: …`"; the clip loop cuts it first | patch |
| 6 | blind | `/log` title falls back to `Untitled`, copy defined nowhere | low | `statusLine` omits the title instead; direct correction | patch |
| 7 | verification-gap, blind | No `bootDaemon` wiring test (registration, shared runner) | medium | grep finds no daemon test sending a read command | patch |
| 8 | verification-gap | No test confines candidates or Next up to the Project | medium | only the `/status` test has a second Project | patch |
| 9 | blind | `exists()` returns a size; the `rows` comment is wrong | low | names mislead; trivial rename | patch |
| 10 | edge | Degraded Evidence row sent by Peek | false | Reviews send degraded rows too (`evidenceCaption`); the file exists | reject |
| 11 | edge | Peek elapsed keeps growing after the current Stage ended | low | only in the short window before the next transition; fix adds a branch | reject |
| 12 | edge | `/log n` with no Stages replies with the bare title | low | an honest empty log; new copy not in spec | reject |
| 13 | edge, blind | `/log` sends an unbounded number of documents | false | Owner decision 2026-12-13: one `sendDocument` per existing file | reject |
| 14 | edge | `/status` clip can end right after a header | low | needs >4096 chars; fix adds a guard loop | reject |
| 15 | edge, blind | Tap with an undefined Task or chat answers silently | low | Task rows are never deleted; rare; fix adds copy | reject |
| 16 | blind | Read queries load every Task | low | single-Owner scale; fix needs a port change | reject |
| 17 | blind | Peek floors minutes while `/log` rounds | low | the matrix row (6 min 30 s → `6 min`) requires the floor | reject |
| 18 | blind | `COORDINATOR_STEPS` hard-coded | false | only `test` and `release` call `steps.run` without a Stage (`test-step.ts:162`, `integration.ts:276,344`); `stepRunsOfTask` needs the step name | reject |
| 19 | blind | Raw state name shown as the Role | false | every `PEEK_STATES` entry has a `STAGE_ROLES` role (`transitions.ts:180`) | reject |
| 20 | blind | `logText` final fallback drops `… n earlier` | false | unreachable: the title is clipped to 80 chars, so the marker plus title always fits | reject |
| 21 | blind | Misc untested paths (`PICK_LOG` tap, `out/` video, escaping, oversize) | low | the behaviors are shared with tested paths; added breadth only | reject |

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
