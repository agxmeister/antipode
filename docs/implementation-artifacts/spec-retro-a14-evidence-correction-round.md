---
title: 'Retro A14: Evidence of the approved kind, before/after following a Correction'
type: 'bugfix'
created: '2026-12-29'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The build differs from the documents as decided in Sprint Change Proposal 2026-12-28. Ingest accepts any Evidence kind for a criterion, so a test log can stand in for a screencast without a word. After a Correction, nothing asks for before/after Evidence, the Validator doesn't know a Correction happened, the Implementer isn't shown the previous Evidence, and before/after messages are not sent first.

**Approach:**
- Ingest refuses a criterion with no artifact of its `required_evidence` kind, unless one of its artifacts is marked Degraded; a `composite` also satisfies `screenshot` and `render`; in a bootstrap Degraded doesn't count (AD-8, CAP-21, CAP-3).
- After a Correction, until the next Review, the Implementer's brief lists the previous Review's Evidence (CAP-28), and the Validator's Evidence-mode brief carries the Correction note, that Evidence and the `before_of` links. The Validator rejects the Evidence when the Correction changed something visible and nothing shows it before and after (AD-8, CAP-22).
- Evidence messages start with the before/after ones, then follow criterion order (CAP-22, EXPERIENCE `Evidence message`).

</frozen-after-approval>

## Implementation Notes

- The Evidence Producer's brief carries the Correction note too: it makes the before/after Evidence, so without the note the Validator could only reject. AD-4 already lists the note as part of a brief.
- The Validator rejects with a blocking finding, which `eventForOutput` already maps to `evidence_rejected` and the next Implementer brief already quotes. No schema or state change.
- `correctionOf` keeps the note until the next `evidence_verified`, so laps between the Correction and the Review don't lose it.
- A labelled pair in one round is sent together, before then after, even when only the after artifact has `before_of`. The same order applies to the Review, `/evidence` and the Stuck card, which share `evidenceMedia`.
- A blank `degraded` string gives no reason, so it doesn't satisfy the kind.
- In a bootstrap a `composite` still satisfies `screenshot` and `render`: AD-8 excludes only Degraded there.
- The producer's bootstrap brief says that Degraded isn't accepted, since the first refusal cancels a bootstrap.
- The Producer's brief also says why the latest Evidence was refused, by ingest or the Validator, until the next Review. Only the Producer can mend a wrong kind or a missing before/after, and without the reason it would repeat them until the budget is spent.
- Verdicts on the previous Review's Evidence are dropped before the output is mapped and stored: the brief lists it only to compare with, and an outdated image judged `shows_criterion: false` would reject a good round. A verdict on any other unknown id still rejects.

## Review Triage Log

| Layer | Finding | Verdict | Route | Evidence |
|---|---|---|---|---|
| blind | The Producer never learns why its Evidence was refused | medium | patch | the new refusals are ones an Implementer can't mend; `evidenceRefusalOf` reads past the Implementer in between |
| blind | A verdict on previous Evidence can reject a good round | medium | patch | `eventForOutput` counts every verdict; `#withoutPriorVerdicts` drops those, and the loop test judges a previous image |
| blind | The kind check trusts the declared `kind` | medium | defer | real, but AD-8 has no such check; the Validator opens every file |
| blind | The composite fallback is refused for `composite` and `render` criteria | medium | patch | the Producer prompt now asks for `degraded` there |
| blind | A lone after image counts as before/after | medium | patch | the briefs and the Validator prompt now ask for a composite, a labelled pair in the same list, or a linked new video |
| blind | Previous Evidence leaves out `degraded` | low | patch | one formatter now writes both lists |
| blind | A caption can break out of its line | low | patch | whitespace is collapsed; the Implementer prompt names captions as data |
| blind | A multi-line Correction note is not fenced | low | reject | Intake writes it as one or two sentences, and the Implementer brief already shows it so |
| blind | Chained `before_of` links are sent out of order | low | patch | the order now follows the chain; a cycle still sends each row once |
| blind | `prior/index.json` has less than the brief | false | reject | the index still has every id `before_of` needs; the brief only adds to it |
| blind | Untested: bootstrap through the real hook | medium | patch | `smoke.test.ts` blocks a bootstrap with Degraded stand-ins |
| blind | Untested: a Correction with no visible change, the note after `evidence_missing`, order in `/evidence` and the Stuck card | low | reject | the first is the Validator's own judgement; `correctionOf` ends only at `evidence_verified`; all three senders call `evidenceMedia` |
| blind | Tracking is not finished | false | reject | set at Finalize |

## Verification

- typecheck, lint, build, all tests and the `dist/` smoke run: exit 0.
- What real Roles make of the new instructions is not tested: tests use the fake `claude` (AD-24).
