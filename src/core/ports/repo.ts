/**
 * Git as the core sees it (AD-5), implemented by `adapters/git`. Clones are addressed by name: a
 * Project's clone is `data/repos/<name>.git`, a staging clone is `data/repos/<staging>.git`.
 * Configuration is read only from `origin/main` at a recorded SHA (AD-22), never from a working tree.
 */
export interface Repo {
  /** The remote URL `repo` resolves to: `host/owner/repo` → `git@host:owner/repo.git`; anything else as given. */
  remoteUrl(repo: string): string;
  /**
   * Clones `url` bare into `staging` with refspec `+refs/heads/*:refs/remotes/origin/*` and fetches.
   * Throws `RepoUnreachableError` when the remote cannot be cloned; leaves nothing behind then.
   */
  ensureClone(url: string, staging: string): Promise<void>;
  /** Fetches `origin` into `refs/remotes/origin/*`, pruning. Throws `RepoUnreachableError`. */
  fetch(name: string): Promise<void>;
  /** The commit `origin/main` points at, or undefined when the remote has no `main`. */
  mainSha(name: string): Promise<string | undefined>;
  /** The text of `path` at commit `sha`, or undefined when no file is there. */
  readFile(name: string, sha: string, path: string): Promise<string | undefined>;
  /** Every file (blob, symlinks excluded) under `dir` at commit `sha`, recursively, with its blob SHA. */
  listTree(name: string, sha: string, dir: string): Promise<Array<{ path: string; blob_sha: string }>>;
  /**
   * Writes `files` (repo-relative path → text) into the worktree at `worktree`, `git rm`s each of
   * `removals` whose blob there is still `blob_sha` (absent or changed ones are left alone) and commits
   * with `message`. Resolves the new commit, or undefined when nothing changed and nothing was committed.
   */
  commitInWorktree(worktree: string, files: Readonly<Record<string, string>>, removals: ReadonlyArray<{ path: string; blob_sha: string }>, message: string): Promise<string | undefined>;
  /** Moves a staging clone to `name`, replacing an orphaned clone or worktree directory of that name. */
  promote(staging: string, name: string): Promise<void>;
  /** Deletes the clone `name` and its worktrees directory; absent ones are fine. */
  discard(name: string): Promise<void>;
  /** Deletes every staging clone left behind (`data/repos/.incoming-*`); returns how many. */
  removeStaging(): Promise<number>;
  /** Creates or fast-forwards the read-only `_main` checkout to `origin/main`; returns its SHA. */
  syncMain(name: string): Promise<string>;
  /** Adds the Task worktree on Branch `antipod/<taskNo>-<slug>` from `baseSha`; returns its path. Idempotent. */
  addTaskWorktree(name: string, taskNo: number, slug: string, baseSha: string): Promise<string>;
  /**
   * Pushes Branch `branch` (committed in its Task worktree, which shares the bare clone's refs) through
   * the bare clone to `origin` (AD-5). Throws with git's reason when the remote refuses or is unreachable.
   */
  pushBranch(name: string, branch: string): Promise<void>;
  /** Removes the Task worktree (its untracked files with it); the Branch is kept. */
  removeTaskWorktree(name: string, taskNo: number): Promise<void>;
  /**
   * Removes the Task worktree, then deletes Branch `antipod/<taskNo>-*` from the clone and from `origin`
   * (a released bootstrap, AD-13). A Branch already gone, locally or on the remote, is fine.
   */
  deleteTaskBranch(name: string, taskNo: number): Promise<void>;
  /** Whether commit-ish `ancestor` is an ancestor of (or equal to) `descendant` in the clone `name`. */
  isAncestor(name: string, ancestor: string, descendant: string): Promise<boolean>;
  /**
   * Rebases the Task worktree's Branch on `origin/main` (AD-13). On a conflict it collects the conflicted
   * paths, then runs `git rebase --abort`, which leaves the Branch as it was.
   */
  rebaseWorktree(name: string, taskNo: number): Promise<RebaseResult>;
  /**
   * Fast-forwards the remote `main` to Branch `branch` by a push through the bare clone, never forced (AD-5).
   * `moved` when `main` is no longer an ancestor of the Branch (another merge landed first).
   */
  fastForwardMain(name: string, branch: string): Promise<'ok' | 'moved'>;
}

/** How a rebase on `origin/main` ended: clean, or aborted on these conflicted paths. */
export type RebaseResult = { ok: true } | { conflicts: string[] };

/** The remote-tracking ref of `main` in every bare clone (AD-5). */
export const ORIGIN_MAIN = 'refs/remotes/origin/main';

/** Prefix of staging clone names; a crashed registration's leftover is removed at the next one. */
export const STAGING_PREFIX = '.incoming-';
