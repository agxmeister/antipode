---
title: 'Sprint Change Proposal: Telegram channel health (401/409), desktop alert, antipod status'
date: '2026-12-19'
trigger_story: '1-4-telegram-adapter'
scope: 'minor'
status: 'approved'
approved: '2026-12-19'
mode: 'batch'
---

# Sprint Change Proposal: Telegram channel health (401/409), desktop alert, `antipod status`

## 1. Issue Summary

**Trigger.** Deferred-work entry from `spec-1-4-telegram-adapter.md` (review pass 1, #9): "Surface a `getUpdates` that keeps failing with 401 (revoked token) or 409 (second poller or webhook) somewhere the Owner sees it, and consider `deleteWebhook` at start."

**Problem.** `Poller.#run` (`src/adapters/telegram/poller.ts`) retries every `getUpdates` error with backoff and logs only `telegram_poll_failed` warnings. When the token is revoked, another program polls the same bot, or a webhook is set, the bot stops hearing the Owner and nobody is told. Telegram is the broken channel, so an outbox notice alone can't be the answer.

**What the documents say today.** Nothing covers this. AD-10's loud delivery-failure notice goes out through Telegram. AD-18 and EXPERIENCE.md's "Mac asleep / bot offline" row cover the Mac being offline (wall-clock jump, silent `Back online`). AD-23 gives only launchd `KeepAlive` and the log file. There is no status command.

**Further evidence.**
- The sender (`src/adapters/telegram/sender.ts`) treats 401 as a permanent 4xx. Every outbox row in a 401 outage is marked `failed` at once, and each queues a delivery-failure notice that can't be delivered either, so outbound messages are lost, not only inbound ones.
- 401 and 409 differ:

| Error | Sends work? | Clears on its own? | Reaction |
|---|---|---|---|
| 401 `Unauthorized` | no | never; the token is read at boot, so a new token needs a restart | stop polling, tell the Owner off Telegram |
| 409 `terminated by other getUpdates request` | **yes** | often (a leftover process, a dev instance on the wrong token) | keep backing off; down after a threshold; tell the Owner **in Telegram** too |
| 409 `can't use getUpdates method while webhook is active` | yes | no, but Antipode can fix it | `deleteWebhook` (pending updates kept), then poll |

**Owner decision 2026-12-19.** Sort the errors as above. On the switch to down: persist channel health, log it, and raise one macOS notification through the host adapter. On recovery: a notice per bound chat. The sender holds rows while the channel is down. Add an `antipod status` CLI command that reads the persisted health.

## 2. Impact Analysis

**Checklist summary.** 1.1–1.3 done (above). 2.x: epic 1 completes as planned; this is a follow-up spec on story 1-4 (as `spec-1-12-git-error-detail` was on 1-12), no new or reordered story; epic 2 is unaffected except that it gains the safety net. 3.1 PRD: no conflict; a dead channel is a case of "bot offline", and NFR-6 is already waived while offline. 3.2 architecture and 3.3 UX: action needed, below. 3.4 other: `config-defaults.md` gains one key.

| Artifact | Location | Change |
|---|---|---|
| PRD, SPEC, glossary, stories.yaml, DESIGN.md | none | none |
| ARCHITECTURE-SPINE.md | Ports and port→adapter tables | new `Alerter` port, implemented by `host` |
| ARCHITECTURE-SPINE.md | AD-10, Rule | new bullet: channel health; `telegram_down` added to the sounding kinds |
| ARCHITECTURE-SPINE.md | AD-19, Rule | the host adapter also raises desktop alerts |
| ARCHITECTURE-SPINE.md | AD-23, Rule | `antipod status` |
| EXPERIENCE.md | Failure and edge-state table | two rows: Telegram down, Telegram back |
| EXPERIENCE.md | Lifecycle notices row; Notifications | list the new notices; `Telegram down` makes a sound |
| config-defaults.md | Limits | `telegram.conflict_down_after_ms` |
| deferred-work.md | spec-1-4 entry | marked resolved when built |

**Technical impact.**
- `adapters/telegram`: poller error sorting, `deleteWebhook`, a channel-health record (a `settings` row) shared by poller and sender, the sender holding rows on 401, and two notice templates.
- `core/ports`: an `Alerter` port.
- `adapters/host`: its implementation (`osascript` on macOS; on Linux, `notify-send` when present, otherwise log only).
- `app/`: wiring, and `antipod status` in the CLI.
- No migration: health lives in `settings`.

## 3. Recommended Approach

Direct Adjustment: documentation edits here, then one follow-up spec `spec-1-4-telegram-channel-health.md` built with `bmad-build`.

- **Effort:** about one story.
- **Risk:** low. The new paths only run on 401/409, and the tests use the grammY transformer fake (AD-24).
- **Timeline:** none; 1-17 is unaffected.

## 4. Detailed Change Proposals

### 4.1 ARCHITECTURE-SPINE.md, layer table, Ports row

OLD: `` `AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber`, `Clock` ``

NEW: `` `AgentRunner`, `StepRunner`, `Repo`, `Messenger`, `Store`, `EvidenceStore`, `WindowReader`, `Transcriber`, `Clock`, `Alerter` ``

**Port table:** add a row `| Alerter | host (desktop notification) |`.

Rationale: AD-1 forbids the telegram adapter importing the host adapter. A port lets `app/` hand the poller an alert function without either adapter knowing the other.

### 4.2 ARCHITECTURE-SPINE.md, AD-10, Rule: new last bullet

NEW:

> - **Channel health.** A `getUpdates` 409 for an active webhook calls `deleteWebhook` (pending updates kept) and polls again. A 401, from either `getUpdates` or the sender, marks the channel `down(token_rejected)` at once and stops polling until restart, since the token is read at boot. A 409 from another poller keeps the backoff and marks the channel `down(other_poller)` once it has lasted `telegram.conflict_down_after_ms`. Health is one `settings` row `telegram.channel` `{state, cause, since, error}`. On the switch to down, the adapter logs an error and raises one desktop alert through `Alerter`. For `other_poller`, where sends still work, it also queues a `telegram_down` notice in every bound chat. While the channel is `down(token_rejected)` the sender leaves outbox rows pending without counting attempts. The first successful `getUpdates` after a down state queues one `telegram_back` notice per bound chat and wakes the sender. `telegram_back` makes a sound after `token_rejected` (the Owner was told only on the Mac) and is silent after `other_poller`.

Same AD, second bullet, sounding kinds:

OLD: `` `disable_notification` is set on every kind except `review_card`, `stuck_card`, `release_failed`, `onboarding_blocked`, `registration_failed`. ``

NEW: `` `disable_notification` is set on every kind except `review_card`, `stuck_card`, `release_failed`, `onboarding_blocked`, `registration_failed`, `telegram_down`, and `telegram_back` after a `token_rejected` outage. ``

Binds: add NFR-5.

### 4.3 ARCHITECTURE-SPINE.md, AD-19, Rule: append

NEW sentence: `` The host adapter also implements `Alerter`: a desktop notification (`osascript` on macOS; `notify-send` where present, otherwise a log line, on Linux). ``

### 4.4 ARCHITECTURE-SPINE.md, AD-23, Rule

OLD: `` `antipod upgrade` pulls, builds, migrates and `launchctl kickstart`s. ``

NEW: `` `antipod upgrade` pulls, builds, migrates and `launchctl kickstart`s. `antipod status` reads the database read-only and prints whether the daemon is running (pid lock), the `telegram.channel` health with its fix, and outbox counts (pending, failed). ``

### 4.5 EXPERIENCE.md, failure and edge-state table: two new rows after "Mac asleep / bot offline"

| Situation | Where | Behavior |
|---|---|---|
| Telegram down | Desktop alert; for another poller also a loud notice in each bound group | Bot token rejected: Mac notification `Antipode can't reach Telegram` · `Bot token rejected. Replace TELEGRAM_BOT_TOKEN and restart; antipod status has details.` Nothing reaches the groups; outgoing messages wait. Another poller, after 5 min: Mac notification `Antipode can't hear Telegram` · `Another program is polling this bot since 14:02.`, and in each group `⚠️ Antipode can't hear this group since 14:02: another program is polling this bot. Messages sent now may be missed.` A webhook is removed without telling the Owner. |
| Telegram back | Notice in each bound group (loud after a rejected token, silent otherwise) | `✅ Antipode hears this group again (down 14:02–16:30: bot token rejected). Messages sent meanwhile are handled now.` After another poller: `✅ Antipode hears this group again (down 14:02–14:31: another program was polling this bot). Resend anything that got no 👀.` |

Rationale: the `👀` ack (NFR-6) tells the Owner exactly which messages Antipode heard. Messages taken by another poller are confirmed to that poller and never reach Antipode.

### 4.6 EXPERIENCE.md, message kinds table, Lifecycle notices row

OLD: `Released, Release failed, paused for window, resumed, onboarding blocked, back online`

NEW: `Released, Release failed, paused for window, resumed, onboarding blocked, back online, Telegram down, Telegram back`

### 4.7 EXPERIENCE.md, Interaction Primitives, Notifications

OLD: `only **Reviews**, **Stuck**, **Release failed**, **Onboarding blocked** and **Registration failed** make a sound. All of these need the Owner's decision.`

NEW: `only **Reviews**, **Stuck**, **Release failed**, **Onboarding blocked**, **Registration failed** and **Telegram down** make a sound, plus **Telegram back** after a rejected token. All of these need the Owner's decision or action.`

### 4.8 config-defaults.md, Limits: new row after `telegram.stale_after_ms`

| Key | Default | Note |
|---|---|---|
| `telegram.conflict_down_after_ms` | 300000 | A `getUpdates` 409 from another poller lasting this long marks Telegram down |

### 4.9 `antipod status` output (copy for the follow-up spec)

```
Daemon    running (pid 4211)
Telegram  down since 2026-12-19 14:02 · bot token rejected (401)
          Replace TELEGRAM_BOT_TOKEN in ~/.antipod/secrets/antipod.env, then restart:
          launchctl kickstart -k gui/<uid>/com.agxmeister.antipod
Outbox    3 waiting · 0 failed
```

- Other Telegram lines: `up`; `down since … · another program is polling this bot (409)` with `Stop the other instance or bot client using this token.`; `off · no TELEGRAM_BOT_TOKEN in secrets/antipod.env`.
- When the daemon isn't running, the first line reads `Daemon    not running` and the Telegram line ends with `(as of <time>)`.
- Exit code 0 when the daemon is running and Telegram is up, otherwise 1, so a script can check it.

## 5. Implementation Handoff

**Scope:** Minor. The documents are edited with this proposal on approval. The Developer agent then writes `docs/implementation-artifacts/spec-1-4-telegram-channel-health.md` and builds it with `bmad-build`.

**Success criteria:**
- **401** (transformer fake, from `getUpdates` or the sender): polling stops; the `telegram.channel` row reads `down/token_rejected`; one `Alerter` call is made; pending outbox rows keep `attempts` unchanged and no delivery-failure notice is queued.
- **Recovery after restart:** a successful poll queues one loud `telegram_back` per bound chat and drains the held rows.
- **409 other poller:** no down state before the threshold. After it: one alert plus one loud `telegram_down` per bound chat. Recovery queues a silent `telegram_back`.
- **409 webhook:** `deleteWebhook` is called with pending updates kept, polling resumes, and no down state is recorded.
- **Repeated failures while down** raise no further alerts or notices.
- **`antipod status`** prints the lines in 4.9 for each state and exits 0 only when the daemon runs and Telegram is up; tests run it against a scratch `ANTIPOD_HOME`.
- `pnpm verify` passes, and the deferred-work entry is marked resolved.
