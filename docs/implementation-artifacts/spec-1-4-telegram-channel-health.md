---
title: 'Telegram channel health: 401/409 reach the Owner, and antipod status'
type: 'feature'
created: '2026-12-19'
status: 'done'
baseline_commit: '35276f404fe2f3dd9452cca9f6d9282048a45b2f'
route: 'dispatch'
review_loop_iteration: 1
context:
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-19.md'
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-20.md'
  - '{project-root}/docs/implementation-artifacts/spec-1-4-telegram-adapter.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `Poller.#run` retries every `getUpdates` error with backoff and only logs `telegram_poll_failed`. A revoked token (401), another poller (409), or a webhook (409) leaves the bot deaf with nobody told. On a 401 the sender also marks every row `failed` at once and queues delivery-failure notices that can't be sent either (deferred-work, spec 1-4 entry, review pass 1 #9).

**Approach:** Implement Sprint Change Proposal 2026-12-19 and its follow-up of 2026-12-20, as written into spine AD-10 (Channel health), AD-19 (`Alerter`), AD-23 (`antipod status`), EXPERIENCE.md ("Telegram down", "Telegram back") and `config-defaults.md` (`telegram.conflict_down_after_ms` = 300000). The copy is the copy in those documents and in proposal §4.9; nothing is reworded.

## Boundaries & Constraints

**Always:**
- Health is the one `settings` row `telegram.channel`: `{state: 'up'|'down', cause?: 'token_rejected'|'other_poller', since, error?, checked_at}`.
- One alert and one set of down notices per outage. Repeated failures while down, and a restart that finds the same cause, raise nothing new.
- A `telegram_back` per bound chat (distinct `projects.telegram_chat_id`) after any down state, including one recorded by an earlier run.
- `deleteWebhook` always sends `drop_pending_updates: false`.
- Desktop alert failures are logged, never thrown.

**Never:**
- No migration, no new Coordinator event or effect; notices are queued by the adapter (as stale-tap replies are).
- Never call `deleteWebhook` unconditionally at start.
- Never touch the default `~/.antipod`; tests use a scratch `ANTIPOD_HOME`, the grammY transformer fake and a fake alert runner.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected |
|---|---|---|
| Token rejected | `getUpdates` 401 | Row `down/token_rejected`; polling stops; one alert `Antipode can't reach Telegram` · `Bot token rejected. Replace TELEGRAM_BOT_TOKEN and restart; antipod status has details.`; no chat notice |
| Sender 401 | any send 401 | Same down state (alert once); the row stays pending with `attempts` unchanged; no `delivery_failed`; the sender holds every chat while `down/token_rejected` |
| Back after restart | row says down, first `getUpdates` succeeds | Row `up`; loud `✅ Antipode hears this group again (down 14:02–16:30: bot token rejected). Messages sent meanwhile are handled now.` per chat; the sender drains held rows |
| Other poller, short | 409 `terminated by other getUpdates` for less than the threshold | Backoff only; nothing recorded |
| Other poller, long | 409 for ≥ `telegram.conflict_down_after_ms` since the first one | Row `down/other_poller` with `since` = first 409; one alert `Antipode can't hear Telegram` · `Another program is polling this bot since 14:02.`; loud `⚠️ Antipode can't hear this group since 14:02: another program is polling this bot. Messages sent now may be missed.` per chat |
| Other poller ends | a success after the above | Silent `✅ Antipode hears this group again (down 14:02–14:31: another program was polling this bot). Resend anything that got no 👀.` per chat |
| Webhook | 409 `webhook is active` | `deleteWebhook({drop_pending_updates:false})`, poll again with no sleep; nothing recorded |
| Webhook returns | a webhook 409 again in the same failure streak | Treated as another poller's 409 (backoff, `conflict`): `down/other_poller` once the streak lasts the threshold, with that row's alert and notices (Owner decision 2026-12-20, SCP 2026-12-20) |
| Malformed token | Bot API 404 `Not Found` | Not treated as token rejected: an ordinary error, as before (Owner decision 2026-12-20) |
| Status | `antipod status` | Lines and exit code per proposal §4.9; exit 0 only when the daemon runs and Telegram is `up` |

</frozen-after-approval>

## Code Map

- `src/core/domain/telegram.ts` -- `LAST_UPDATE_ID_SETTING`, `LOUD_KINDS` (add `telegram_down`); add `CHANNEL_SETTING`, the health zod schema and type.
- `src/core/ports/` -- new `alerter.ts`: `Alerter { alert(title, body): Promise<void> }`.
- `src/adapters/host/runner.ts` -- existing host adapter; the new `alerter.ts` sits beside it with an injectable runner and platform.
- `src/adapters/telegram/poller.ts` -- `#run` catch block, `errorText`; the harness in `test/adapters/telegram/poller.test.ts` (`sleep` fake, `fakeClock`).
- `src/adapters/telegram/sender.ts` -- `classify` (401 is a permanent 4xx today), `#attempt`, `wake`, `#send` sets `disable_notification` from `LOUD_KINDS`.
- `src/adapters/telegram/messenger.ts` -- builds the poller and sender, `enqueue`, `TelegramConfig`, `#env.timeZone`; `cards/back-online.ts` is the model for a small card; `cards/card.ts` `localTime`, `textMessage`, `escapeHtml`.
- `src/app/config.ts` -- the `telegram` block; `src/app/daemon.ts:191-219` wiring.
- `src/app/cli.ts` -- `USAGE`, `switch`; `pid-lock.ts` (`readPid`/`isAlive` are private); `home.ts` `homePaths`; `ops/upgrade.ts` `LAUNCHD_LABEL`; `adapters/sqlite/db.ts` `openDatabaseReadOnly`; `secrets.ts` reads `TELEGRAM_BOT_TOKEN`.
- `test/helpers/telegram.ts` -- `fail(method, {error_code, description}, times)`.

## Tasks & Acceptance

**Execution:**
- [x] `src/core/domain/telegram.ts`, `src/core/ports/alerter.ts` -- health schema, `CHANNEL_SETTING`, `telegram_down` in `LOUD_KINDS`, the `Alerter` port.
- [x] `src/adapters/host/alerter.ts` -- `DesktopAlerter`. macOS: `osascript -e 'on run argv' -e 'display notification (item 2 of argv) with title (item 1 of argv)' -e 'end run' <title> <body>` (argv, no quoting). Linux: `notify-send`; on ENOENT, a log line. Elsewhere: a log line.
- [x] `src/adapters/telegram/channel.ts` -- `ChannelHealth`: `rejected(error)`, `conflict(error)` (first-conflict time in memory), `ok()`, `holding()`. It reads the row at construction, writes it on each transition and on the first success of a boot, alerts, and queues `telegram_down`/`telegram_back` through `enqueue`. `telegram_back` passes `disable_notification: false` in its params after `token_rejected`.
- [x] `src/adapters/telegram/poller.ts` -- sort errors (401 → `rejected` and return; webhook 409 → `deleteWebhook` once per streak; other 409 → `conflict`; success → `ok`).
- [x] `src/adapters/telegram/sender.ts` -- 401 → `channel.rejected`, the row left untouched, the worker stops. `wake` and the drain do nothing while `holding()`. An explicit boolean `disable_notification` in the payload params wins over `LOUD_KINDS`.
- [x] `src/adapters/telegram/messenger.ts`, `src/app/config.ts`, `src/app/daemon.ts` -- `conflictDownAfterMs` config (default 300000), `alerter` option, wiring with `DesktopAlerter`; `ok()` wakes the sender.
- [x] `src/app/pid-lock.ts`, `src/app/status.ts`, `src/app/cli.ts`, `src/core/ports/store.ts`, `src/adapters/sqlite/store.ts` -- export `lockHolder(file)`; add `outboxCounts(): {pending, failed}`; add `statusReport` and the `status` command (usage line `status    Show the daemon, Telegram health and the outbox`).
- [x] Tests -- `test/adapters/telegram/channel.test.ts`, plus additions to `poller.test.ts` and `sender.test.ts`, `test/adapters/host/alerter.test.ts`, `test/app/status.test.ts` (or `cli.test.ts`) and `config.test.ts`. Together they cover every matrix row.
- [x] `docs/implementation-artifacts/deferred-work.md` -- mark the spec 1-4 entry resolved.
- [x] `src/adapters/telegram/poller.ts` -- a webhook 409 after the streak's one `deleteWebhook` goes to `channel.conflict` like another poller's 409.
- [x] `src/core/domain/telegram.ts` -- `channelHealthSchema` is a union on `state`: `down` requires `cause`, and `up` has none. `ok()` no longer guesses a cause.
- [x] `src/adapters/telegram/messenger.ts` -- `TelegramConfig.conflictDownAfterMs` is required and `CONFLICT_DOWN_AFTER_MS` is dropped, so `config.ts` holds the only default; test configs pass the field.
- [x] `test/helpers/daemon.ts` -- `bootFakeDaemon` passes a recording fake `alerter` by default (AD-24).
- [x] Tests:
  - a messenger test with a configured `conflictDownAfterMs` (e.g. 60000) that goes `down/other_poller` after that time;
  - a messenger test asserting no `sendMessage` before the first good poll while the recorded row is `down/token_rejected`, which proves the sender gets the shared channel;
  - a status test with `sent` rows that are counted in neither bucket;
  - a poller test for the returning webhook.

**Acceptance Criteria:**
- Given the daemon is not running, when `antipod status` runs, then the first line reads `Daemon    not running`, the Telegram line ends `(as of <checked_at>)`, and the exit code is 1.
- Given no `TELEGRAM_BOT_TOKEN`, when `antipod status` runs, then the Telegram line reads `off · no TELEGRAM_BOT_TOKEN in secrets/antipod.env`.
- Given any down state, then the poller and sender together raise exactly one `Alerter` call per outage.

## Implementation Notes

## Spec Change Log

- **Loop 1 (2026-12-20), intent_gap, review pass 1.**
  - **Triggering findings.**
    - A webhook that returns after the one delete left Telegram deaf with nobody told.
    - A malformed token gets a 404.
  - **Owner decisions.**
    - 1a: a returning webhook counts as another poller (SCP 2026-12-20; spine and EXPERIENCE edited).
    - 2b: a 404 is not treated as token rejected.
  - **Amended.** The frozen matrix (rows Webhook, Webhook returns, Malformed token); the context list; the tasks. Pass 1's patch findings were added as tasks, so the re-derived code includes them.
  - **Known-bad state avoided.** A persistent webhook 409 backs off forever with only a log line.
  - **KEEP.** The pass-1 implementation was reviewed and found sound everywhere else. It is saved as a patch at `/private/tmp/claude-504/-Users-alexeyfilatev-Documents-Projects-agxmeister-antipod/25b3dc0e-4029-46ea-b6da-4ff4c6da82ff/scratchpad/prior-impl-1-4-health.patch` (against the baseline, `git apply` clean). Reapply it as the starting point, then make only the unchecked tasks' changes. Keep:
    - the `ChannelHealth` design;
    - `sortPollError`;
    - the sender's `holding()` gating and the explicit `disable_notification` override;
    - `statusReport` and its lines;
    - `DesktopAlerter` with argv-based `osascript`;
    - all of its tests.

## Review Triage Log

Pass 1 (blind-hunter, edge-case-hunter, verification-gap).

- medium, intent_gap: a webhook 409 that comes back after the one `deleteWebhook` (the delete failed, or something re-registers the webhook) only backs off with `telegram_poll_failed`, so Telegram is deaf and nobody is told. This is the frozen matrix's "never down" (`poller.ts` webhook branch). Blind and edge-case reviewers both raised it.
- medium, intent_gap: a malformed token gets a Bot API 404 `Not Found`, not a 401. `sortPollError` and the sender's `classify` treat it as an ordinary error, so the poller backs off forever and the sender fails rows with notices that can't be sent. The frozen matrix and AD-10 name only 401. Raised by edge-case-hunter.
- medium, patch: the configured `conflict_down_after_ms` is never shown to reach `ChannelHealth` through the messenger; every threshold test injects the value directly (verification-gap).
- medium, patch: no messenger-level test shows the sender gets the shared channel; with that wiring dropped, the 401 test still passes (verification-gap).
- medium, patch: `outboxCounts` is never tested with `sent` rows present (verification-gap and blind-hunter).
- low, patch: `test/helpers/daemon.ts` boots with the real `DesktopAlerter`, against AD-24; a future down test would run `osascript` (verification-gap).
- low, patch: `channelHealthSchema` accepts `{state:'down'}` without a cause, and `ok()` guesses `token_rejected` (blind-hunter). The fix is a discriminated union.
- low, patch: the 300000 default is in both `config.ts` and `messenger.ts` (`CONFLICT_DOWN_AFTER_MS`, optional field), so they can drift (blind-hunter).
- low, rejected: after a restart that finds `down/token_rejected`, a 409 run of 5 minutes switches the cause to `other_poller`, so the loud token back notice is lost and the sender holds for those minutes. This needs a token fix and another poller at the same time, and the fix adds branches. The Owner still gets the loud `telegram_down` (blind-hunter, edge-case-hunter).
- low, rejected: a change of cause while already down raises a second alert and resets `since`. A new cause needs a different fix, so a new alert is the useful outcome (edge-case-hunter, both claims).
- low, rejected: `checked_at` is the last transition or boot confirmation, not the last poll, so `(as of …)` dates the state, not the last poll. The approved copy is "as of"; per-poll writes would add load for a stopped-daemon view (blind-hunter).
- low, rejected: `antipod status` on an unmigrated or corrupt database. `cli.ts` already catches it and prints `antipod status: <error>` with exit 1, not a stack trace (blind-hunter, edge-case-hunter).
- low, rejected: a recycled pid reads as running. This is the same `isAlive` the pid lock relies on, and it predates this change (edge-case-hunter).
- low, rejected: non-409 errors between two 409s keep the first-conflict time. This only matters after hours with no successful poll, when the bot is already deaf (edge-case-hunter).
- low, rejected: a `ChannelHealth` write that throws inside the poller's catch ends the loop. `handleUpdate`'s unguarded `setSetting` has the same pre-existing risk, and busy_timeout is 5 s (edge-case-hunter).
- low, rejected: the stored Bot API `error` is not shown, and times carry no date. The copy is the approved copy (blind-hunter).
- low, rejected: the `~` path rendering is untested. It is cosmetic (verification-gap).
- low, rejected: assorted untested paths: `sortPollError` with non-Grammy errors, the `execAlert` timeout, the sender without a channel (blind-hunter).
- false: an `Alerter` that throws synchronously. `DesktopAlerter.alert` is `async`, and the port says it never rejects (edge-case-hunter).
- false: outage spans are only tested as `12:00–12:00`. `channel.test.ts` advances the clock and asserts real spans (`14:02–16:30`, `14:02–14:31`) (blind-hunter).
- false: `(as of …)` missing on `off` and `unknown`. The AC applies when a health row exists, and those lines have none (edge-case-hunter).
- false: the spec is not in the diff, and `sprint-status.yaml` has no entry. The spec goes to the edge-case layer as the claims file, and follow-up specs are not sprint keys (precedent: `spec-1-12-git-error-detail`) (blind-hunter).
- low, rejected: the CLI usage line does not document the exit codes. They are in the proposal and the spec (blind-hunter).

Pass 2 (blind-hunter, edge-case-hunter, verification-gap), after loop 1.

- medium, patch: no daemon-level test boots through `bootDaemon` with a non-default `telegram.conflict_down_after_ms` and reads `harness.alerts`. A wrong mapping, or an ignored injected alerter, would pass (verification-gap and blind-hunter).
- medium, patch: a failed `deleteWebhook` is never tested. Removing its try/catch would kill the poll loop unnoticed (verification-gap, blind-hunter, edge-case-hunter).
- false: a failed delete is reported as "another program is polling this bot". A webhook that returns in the streak counts as another poller by Owner decision 2026-12-20 (SCP 2026-12-20), including when the delete failed (blind-hunter, edge-case-hunter).
- low, rejected: a failed `deleteWebhook` is logged at warn rather than error. The outage is still surfaced through `other_poller` (blind-hunter).
- false: `unknown · not polled yet` is unapproved copy. It was in the spec's Design Notes at Checkpoint 1, which the Owner approved (blind-hunter).
- low, rejected: an unreadable row reads as `not polled yet`. That needs a hand-edited `settings` row, and the daemon logs `telegram_channel_unreadable` (blind-hunter).
- maybe-false, defer (medium if true, unverified): under launchd, `osascript display notification` may be suppressed until notification permission is granted, while it still exits 0 and the code logs `desktop_alert`. The same goes for `notify-send` without a session bus. Settle it by raising a test alert from the installed LaunchAgent on the Owner's Mac (blind-hunter).
- low, rejected: `DesktopAlerter` lacks tests for macOS ENOENT and the timeout. Linux ENOENT exercises the same branch (blind-hunter).
- low, rejected: a restart resets the 409 streak, so a crash loop never reaches the threshold. KeepAlive restarts only on a crash, and a crash loop has its own symptoms (blind-hunter).
- low, rejected: a stale `telegram_down` delivered after a later cause change. This needs a token revoked during an `other_poller` outage, and the notices then arrive in order before `telegram_back` (blind-hunter).
- carried, low, rejected: the cause flips `token_rejected` → `other_poller`, now raised as a sender 401 during a poller 409 run. A revoked token makes `getUpdates` answer 401, not 409, so the poller confirms the same cause (blind-hunter, edge-case-hunter, plus the one-alert-per-outage claim).
- carried, low, rejected: `antipod status` on an unmigrated database (blind-hunter, edge-case-hunter).
- carried, low, rejected: `up` without `(as of …)` while the daemon runs, now also raised for 404s and network errors. Those are ordinary errors by design and by Owner decision 2026-12-20 (blind-hunter, edge-case-hunter).
- carried, low, rejected: the untested `~` path, the uid fallback and the as-of suffix (blind-hunter).
- carried, false: an `Alerter` that throws synchronously (blind-hunter, edge-case-hunter).
- carried, low, rejected: the HH:MM-only spans in the approved copy (blind-hunter).
- carried, low, rejected: non-409 errors keep the first-conflict time (blind-hunter, edge-case-hunter).
- carried, low, rejected: `ChannelHealth` writes or enqueues that throw inside the poller, including `ok()` in the try block and a partial back-notice loop (edge-case-hunter, three claims).

## Design Notes

- **Holding after a restart.** The sender holds whenever the persisted row says `down/token_rejected`, including at boot. The first good `getUpdates` releases it, so a bad token never burns rows, and a fixed token drains them within one poll.
- **Polling.** The poller stops only on its own 401; a sender 401 reaches it on its next poll.
- **Status times.** `YYYY-MM-DD HH:MM` in the system time zone. Chat copy uses `localTime` with the messenger's time zone.
- **No row yet.** The Telegram line reads `unknown · not polled yet`.

## Verification

**Commands:**
- `pnpm verify` -- expected: typecheck, lint (AD-1 layering: telegram imports only the `Alerter` port, never `adapters/host`), build, all tests and the dist smoke run pass.
- `ANTIPOD_HOME=$(mktemp -d) node src/app/cli.ts status` -- expected: `Daemon    not running`, Telegram `off`, exit 1.
