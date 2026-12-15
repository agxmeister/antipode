---
title: 'Sprint Change Proposal: AD-12 corrections (/cost window block, endpoint spike, five-hour share)'
date: '2026-12-15'
trigger_story: '1-16-usage-window-and-cost'
scope: 'minor'
status: 'approved'
approved: '2026-12-15'
mode: 'batch'
---

# Sprint Change Proposal: AD-12 corrections (/cost window block, endpoint spike, five-hour share)

## 1. Issue Summary

**Trigger.** Planning story 1-16 (spec `docs/implementation-artifacts/spec-1-16-usage-window-and-cost.md`, approved 2026-12-15) found three places where spine AD-12 is behind DESIGN, `config-defaults.md` or the Owner's decisions.

1. **`/cost` window block.** AD-12 ends: "`/cost` reads `cost_samples` grouped by Task, Project or window." DESIGN's Cost reply opens with **This window** (`${share}% used · resets ~${time}`). Utilization and `resets_at` are not in `cost_samples`; they are in `usage_samples` (each reading, or estimate, stored by the meter). Read literally, AD-12 forbids the block DESIGN asks for. Spec 1-16 reads the latest `usage_samples` row for it.
2. **Endpoint spike.** AD-12 still tags the OAuth usage endpoint `[ASSUMPTION: undocumented endpoint; spike before relying on it]`. `config-defaults.md` → "Usage Window reading" records the spike as done on 2026-11-06, with the endpoint, headers, Keychain item and field mapping (`seven_day` → `weekly`).
3. **Which window.** AD-12 says "Window share per Stage is the utilization delta" without naming the window. Owner decision 2026-12-15 (spec 1-16): the share shown on the cost line and in **This window** is the five-hour window's.

## 2. Impact Analysis

**Epic and story impact.** None. Story 1-16 is not yet implemented, and its spec already follows the corrected text. No story reopens.

| Artifact | Location | Change |
|---|---|---|
| PRD, epics, UX docs, SPEC, config-defaults | — | none |
| ARCHITECTURE-SPINE.md | AD-12, Rule | endpoint tag → pointer to `config-defaults.md`; share names the five-hour window; `/cost` also reads the latest `usage_samples` row |

**Technical impact.** None. No code exists yet for 1-16.

## 3. Recommended Approach

Direct Adjustment, documentation only. No risk, no timeline impact.

## 4. Detailed Change Proposals

**4.1 ARCHITECTURE-SPINE.md, AD-12, Rule (one sentence-level edit per item)**

OLD: `` the `anthropic-usage` adapter calls the OAuth usage endpoint Claude Code's own `/usage` uses `[ASSUMPTION: undocumented endpoint; spike before relying on it]`, and a `null` reading falls back to the core estimator over `cost_samples`. Window share per Stage is the utilization delta sampled after the Stage `[ASSUMPTION]`, shown as `—` when unknown. ``

NEW: `` the `anthropic-usage` adapter calls the OAuth usage endpoint Claude Code's own `/usage` uses (undocumented; spike, endpoint and field mapping in `config-defaults.md` → Usage Window reading), and a `null` reading falls back to the core estimator over `cost_samples`. Window share per Stage is the five-hour utilization delta sampled after the Stage `[ASSUMPTION]`, shown as `—` when unknown. ``

Rationale: items 2 and 3. The spike is done and recorded; the spine points to it instead of asking for it. The share names its window. The `[ASSUMPTION]` on the delta method stays: it is unproven while Stages run concurrently.

OLD: `` `/cost` reads `cost_samples` grouped by Task, Project or window. ``

NEW: `` `/cost` reads `cost_samples` grouped by Task or Project, and the latest `usage_samples` row for its window block. ``

Rationale: item 1. Matches DESIGN's Cost reply and spec 1-16; the meter stays the only writer of both tables.

## 5. Implementation Handoff

**Scope:** Minor. The spine is edited with this proposal. No code change; story 1-16 implements against the corrected AD-12.

**Success criteria:** AD-12 allows the **This window** block, points to the recorded spike, and names the five-hour window for the share.
