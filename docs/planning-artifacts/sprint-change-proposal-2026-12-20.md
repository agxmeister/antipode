---
title: 'Sprint Change Proposal: a returning webhook counts as another poller'
date: '2026-12-20'
trigger_story: '1-4-telegram-adapter'
scope: 'minor'
status: 'approved'
approved: '2026-12-20'
mode: 'batch'
---

# Sprint Change Proposal: a returning webhook counts as another poller

## 1. Issue Summary

**Trigger.** Review pass 1 of `spec-1-4-telegram-channel-health.md`, which implements Sprint Change Proposal 2026-12-19.

**Problem.** AD-10's Channel health rule calls `deleteWebhook` once on a webhook 409. If the webhook comes back (the delete failed, or another service using the same token keeps setting it), the poller only backs off and logs. Telegram is deaf and the Owner is not told, which is the problem the 2026-12-19 proposal set out to fix.

**Also raised.** A malformed token gets a Bot API 404 instead of a 401. Owner decision 2026-12-20: no change; only a 401 marks the token rejected.

## 2. Impact Analysis

| Artifact | Location | Change |
|---|---|---|
| ARCHITECTURE-SPINE.md | AD-10, Channel health | a webhook 409 that returns in the same streak counts as another poller's 409 |
| EXPERIENCE.md | Failure table, Telegram down | the webhook sentence adds "one that comes back counts as another poller" |
| PRD, SPEC, DESIGN, config-defaults | none | none |

No new copy and no new config key: the outage is shown with the existing `other_poller` copy and threshold.

## 3. Recommended Approach

Direct Adjustment, folded into the open spec `spec-1-4-telegram-channel-health.md`.

## 4. Detailed Change Proposals

**4.1 ARCHITECTURE-SPINE.md, AD-10, Channel health**

OLD: `` A `getUpdates` 409 for an active webhook calls `deleteWebhook` (pending updates kept) and polls again. ``

NEW: `` A `getUpdates` 409 for an active webhook calls `deleteWebhook` (pending updates kept) and polls again; a webhook 409 that returns in the same failure streak counts as another poller's 409. ``

**4.2 EXPERIENCE.md, Telegram down row**

OLD: `A webhook is removed without telling the Owner.`

NEW: `A webhook is removed without telling the Owner; one that comes back counts as another poller.`

## 5. Implementation Handoff

**Scope:** Minor. The documents are edited with this proposal, and the open spec implements it.

**Success criterion:** after one `deleteWebhook`, webhook 409s that last `telegram.conflict_down_after_ms` mark the channel `down/other_poller`, with the same alert and notices.
