---
title: 'A git failure reads cause first, without the command line'
type: 'bugfix'
created: '2026-12-18'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context:
  - '{project-root}/docs/implementation-artifacts/spec-1-12-integration-and-release.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `GitError`'s message is `git <args> failed: <firstErrorLine>`. The args carry absolute paths, and `oneLineDetail` clips the detail at 200 characters. A git failure's Stage detail is therefore mostly the command line, and the Stuck card loses the cause. For example, a refused push to `main` reads `last failure: merge (git --git-dir /…/training.git push --quiet origin refs/heads/antipod/2-rest-timer:refs/heads/main failed: error: failed to…)`. The remote's reason (`protected branch: main`) never appears (deferred-work, spec 1-12 entry of 2026-12-18).

**Approach:** Owner decision 2026-12-18: cause first, no command line.
- A git failure reads `<what Antipode was doing> failed: <reason>`. A refused push to `main` in `fastForwardMain` reads `push to main refused: <reason>`, for example `push to main refused: protected branch: main`. Any other git failure reads `git <subcommand> failed: <reason>`, for example `git worktree add failed: …`.
- The reason is chosen from git's stderr in this order:
  1. the remote's own `remote:` lines, without that prefix and without progress lines;
  2. `! [remote rejected] … (<why>)` or `! [rejected] … (<why>)`, giving `<why>`;
  3. a `fatal:` or `error:` line other than git's generic `error: failed to push some refs`;
  4. that generic line, or the first line.
- The full command and stderr stay in the log. Only the line the Owner sees changes.
- `RepoUnreachableError` (registration's refusal copy) keeps its current text.
- The deferred-work entry is marked resolved.

</frozen-after-approval>

## Implementation Notes

- **`GitError`** (`src/adapters/git/repo.ts`). The message is now `git <verb> failed: <reason>`:
  - `gitVerb` skips the `--git-dir`/`-C`/`-c` pairs and names `worktree <sub>`.
  - `gitReason` follows the frozen order. Among `remote:` lines, a host's `error:` line beats a banner. A `! [remote failure]` line, or a rejected ref with no reason, gives its bracket text.
  - The error keeps `args`, `stderr`, `exitCode`, `timedOut` and `reason`.
- **`fastForwardMain`** throws `push to main refused: <reason>` (with `cause`) only when the remote said no, which `remoteRefused` detects from a `remote:` line or a rejected ref. A timeout or lost connection keeps `git push failed: …`.
- **Log.** `#git` logs `git_failed` with the args, exit code, timeout flag and the last 4 KB of stderr.
  - It logs at `debug` for calls whose failure is an answer (`PROBE`): `rev-parse --verify`, `merge-base --is-ancestor`, `#isWorktree`, the rebase that may conflict, and `push --delete` of a ref already gone.
  - Every other failure logs at `warn`.
  - A genuine failure of a probed rebase or delete is still thrown and logged by its caller, without the command.
- **Registration.** `firstErrorLine` and `RepoUnreachableError` are unchanged, so registration copy is the same.
- **Tests.**
  - `repo.test.ts`: `gitReason` order, banner, remote failure, and rejected ref with no reason; `remoteRefused`; `gitVerb`; the refused-push message; a failure's message without the command; `warn` vs. `debug` logging.
  - `loop.test.ts`: the Stage detail and `stuck_reason` read `push to main refused: protected branch: main`.
- **Flaky test.** `loop.test.ts` "round 2 prior" failed once under full-suite load. It passed on every rerun with and without this change, so it is timing, not this change.

## Review Triage Log

Pass 1 (blind-hunter).

- medium, patched: a timed-out or unreachable push read `push to main refused: …`. `refused` now needs a remote refusal in stderr.
- low, patched: a rebase conflict and an already-deleted remote ref logged `git_failed` at `warn`. They are now probes.
- low, patched: the logged stderr is capped to its last 4 KB.
- low, patched: a host banner before `remote: error: …` won. The remote's `error:` line is preferred now.
- low, patched: `! [remote failure]` and a rejected ref with no `(why)` fell through to the generic push line.
- medium, patched: `gitVerb`, "no command in the message" and the `debug`/`warn` split were untested.
- done at finalize: the deferred-work entry is marked resolved.
- false: "the rewrap drops `GitError` fields". `cause` carries the `GitError`, and every caller of `fastForwardMain` reads only `message` (`integration.ts`).
- low, rejected: the lost race (`moved`) and the best-effort fetch still log at `warn`. Both are real failures worth a log line, and they are rare.
- low, rejected: `commit -m <message>` in the logged args. The only messages are `antipod: contract v<n>`, and the old message already carried every arg.
- low, rejected: `firstErrorLine` keeping its own noise filter. The frozen intent keeps registration copy unchanged, and sharing `NOISE` would change it.
