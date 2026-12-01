---
title: 'Sprint Change Proposal: an accepted failure reaction and Stage failure detail on the Stuck card'
date: '2026-12-01'
trigger_story: '1-11-review-sequence-accept-and-correction'
scope: 'minor'
status: 'approved'
approved: '2026-12-01'
mode: 'batch'
---

# Sprint Change Proposal: an accepted failure reaction and Stage failure detail on the Stuck card

## 1. Issue Summary

**Trigger.** Two deferred items reviewed on 2026-12-01, after story 1-11 and before 1-12 (`deferred-work.md`, entries from spec-1-4 and spec-1-7).

1. **`❌` is not a reaction Telegram accepts.** AD-10 says that when Intake gives up, the adapter "replaces the reaction with `❌` and a reply". `setMessageReaction` accepts only Telegram's standard reaction set. That set includes `👀` and `👎` but not `❌` (grammY 1.46 `ReactionTypeEmoji`, checked 2026-12-01). `TelegramMessenger.failAck` follows AD-10 today: Telegram refuses the reaction, the refusal is logged, and only the reply arrives, while the `👀` stays on the message.
2. **The Owner can't see why a Stage failed.** When a Stage uses up its retries, the Stuck card reads `implementer Stage failed 3 times; last failure: launch`. The actual cause, such as `no Role reviewer`, `ANTHROPIC_API_KEY is not set`, exit code and stderr, or the failing schema path, is only in the log. The Owner asked for this as a follow-up on 2026-11-15 (spec-1-7 review finding #21). The 1-7 frozen matrix says "with the reason logged".

**Owner decisions (2026-12-01).**
- The failure reaction is `👎`, and the reply stays as it is.
- The Stuck card carries one clipped line of detail. The full detail stays in the log.
- Both changes ship in one small follow-up spec under story 1-11, built before 1-12.

## 2. Impact Analysis

**Epic impact.** None. No story is added, removed or reordered.

**Story impact.**
- **1-11 (in review):** a follow-up spec, `spec-1-11-failure-feedback.md`, is built before the 1-11 walkthrough. This follows the `spec-1-9-*` and `spec-1-6-pid-reuse-guard` pattern.
- **1-4 and 1-7 (done):** their frozen blocks are not edited. This proposal supersedes 1-7's "with the reason logged" row and AD-10's `❌` reaction.
- **1-12 and later:** they inherit both rules. The Integration and Release failures in 1-12 use the same reaction and detail path.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| ARCHITECTURE-SPINE.md | AD-10, Telegram (line 221) | `❌` reaction → `👎` |
| ARCHITECTURE-SPINE.md | AD-3 generic events (line 105) | `❌` → `👎` for an Intake give-up in `draft` |
| ARCHITECTURE-SPINE.md | AD-4 Stage failure (line 168) | `stage_failed` carries a one-line `detail`; `stuck_reason` quotes it |
| EXPERIENCE.md | State Patterns, Intake or transcription failure (line 155) | `❌` → `👎` |
| EXPERIENCE.md | Component Patterns, Stuck card (line 124) | Reason line when a Stage kept failing |
| DESIGN.md | frontmatter `components` (line 42) | Add `glyph-fail-ack` next to `glyph-ack` |
| config-defaults.md | `intake.retries` (line 16) | `❌` → `👎` |

**No change needed:**
- PRD FR-12 and SPEC CAP-12 already say "the reason is recorded".
- The `❌` text glyph (`glyph-fail`) in message text (`❌ Can't register`, `❌ … couldn't be delivered`, `❌ #12 merged · release failed`) is unaffected, because Telegram allows any text.

**Technical impact.**
- **Reaction:** `FAIL_REACTION` and the doc comments that name `❌` as a reaction (`messenger.ts`, `ports/messenger.ts`, `poller.ts`, `transitions.ts`, `contract.ts`).
- **Stage failure detail:**
  - `stage_failed` gains an optional `detail`.
  - The AgentRunner and the stage runner fill it in.
  - It is persisted on the `stages` row, through a new forward-only migration if the existing `reason` column cannot hold it.
  - The exhausted-retries `reason` in `transitions.ts` quotes it.
- **Tests:** the poller and messenger reaction tests, and the transitions and stuck-card tests.

## 3. Recommended Approach

**Direct adjustment.**
- **Effort:** small. One constant and one optional event field carried to one rendered line.
- **Risk:** low.
  - The detail is one clipped line, built from what the daemon already logs.
  - Stages get no Project secret values (AD-14), so stderr from `claude` is not expected to carry them. The detail never includes environment values.
- **Timeline:** about one short build before 1-12.

## 4. Detailed Change Proposals

### Architecture

**ARCHITECTURE-SPINE.md, AD-10 Telegram (line 221)**

OLD:
> The adapter reacts `👀` before any processing; after `intake.retries` failures it replaces the reaction with `❌` and a reply.

NEW:
> The adapter reacts `👀` before any processing; after `intake.retries` failures it replaces the reaction with `👎` and a reply (`❌` is not in Telegram's reaction set).

Rationale: an Owner-visible rule that the Bot API cannot carry out is a broken rule.

**ARCHITECTURE-SPINE.md, AD-3 generic events (line 105)**

OLD:
> Either way the Owner's latest message of the draft gets `❌` and a reply (AD-10).

NEW:
> Either way the Owner's latest message of the draft gets `👎` and a reply (AD-10).

**ARCHITECTURE-SPINE.md, AD-4 Stage failure (line 168)**: append after "…its event is `failed(timeout)` with tokens recorded as unknown."

NEW (added):
> `stage_failed` carries its fixed `reason` and an optional `detail`: one line, at most 200 characters. The detail is the launch error message, `exit <code>: <last non-empty stderr line>`, or the first failing output path with its validation message. It is stored on the Stage row and never includes environment values. The full detail is logged. `stage_retries_exhausted` sets `stuck_reason` to `${role} Stage failed ${n} times; last failure: ${reason}`, followed by ` (${detail})` when the last failure has one.

Rationale: PRD FR-12 says "the reason is recorded". Recording it in the log alone left the Owner unable to act on a Stuck card without a terminal.

### UX

**EXPERIENCE.md, State Patterns, Intake or transcription failure (line 155)**

OLD:
> After the retry limit, `👀` is replaced by `❌` with a reply: …

NEW:
> After the retry limit, `👀` is replaced by `👎` with a reply: …

**EXPERIENCE.md, Component Patterns, Stuck card (line 124)**

OLD:
> Contents: Triage's one-line reason, then up to 3 lines on what was attempted.

NEW:
> Contents: Triage's one-line reason, or when a Stage kept failing, `${role} Stage failed ${n} times; last failure: ${reason} (${detail})`, for example `last failure: launch (no Role reviewer)`. Then up to 3 lines on what was attempted.

**DESIGN.md, frontmatter `components` (after line 42)**

NEW (added):
> `glyph-fail-ack: { glyph: '👎', meaning: 'Owner Message could not be processed (reaction)' }`

### Spec companions

**config-defaults.md, `intake.retries` (line 16)**

OLD: `Before \`👀\` becomes \`❌\``
NEW: `Before \`👀\` becomes \`👎\``

### Implementation artifacts

- **deferred-work.md:** mark the spec-1-4 `❌` reaction entry and the spec-1-7 failure-detail entry `resolved` by this proposal.
- **New spec `spec-1-11-failure-feedback.md`:** written by `bmad-build` from this proposal and built before the 1-11 walkthrough.

## 5. Implementation Handoff

**Scope: minor.** The doc edits are applied when this proposal is approved. The code ships through `bmad-build` as `spec-1-11-failure-feedback.md`.

**Success criteria:**
- Intake gives up on an Owner message → the transformer records `setMessageReaction` with `👎`, then the reply. No reaction call names `❌`.
- A Stage whose launch throws `no Role reviewer` uses up its retries → the Stuck card's reason line reads `… last failure: launch (no Role reviewer)`.
- A detail longer than 200 characters is clipped. A failure with no detail renders exactly as it does today.
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` all exit 0.
