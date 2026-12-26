import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COMMIT_IDENTITY, FETCH_REFSPEC, firstErrorLine, GitRepo, gitEnv, gitReason, gitVerb, remoteRefused, remoteUrl } from '../../../src/adapters/git/repo.ts';
import { RepoUnreachableError } from '../../../src/core/domain/errors.ts';
import { ORIGIN_MAIN } from '../../../src/core/ports/repo.ts';
import { createTempRemote, git, validRecipe } from '../../helpers/git.ts';

function setup(): { repo: GitRepo; data: string; secrets: string } {
  const root = mkdtempSync(join(tmpdir(), 'antipod-git-'));
  const data = join(root, 'data');
  const secrets = join(root, 'secrets');
  mkdirSync(secrets);
  return { repo: new GitRepo({ dataDir: data, secretsDir: secrets }), data, secrets };
}

describe('remoteUrl', () => {
  it('turns host/owner/repo into an SSH URL and leaves schemes, git@ and absolute paths alone', () => {
    expect(remoteUrl('github.com/agxmeister/training')).toBe('git@github.com:agxmeister/training.git');
    expect(remoteUrl('github.com/agxmeister/training.git')).toBe('git@github.com:agxmeister/training.git');
    expect(remoteUrl('https://github.com/a/b.git')).toBe('https://github.com/a/b.git');
    expect(remoteUrl('ssh://git@host/a/b')).toBe('ssh://git@host/a/b');
    expect(remoteUrl('git@github.com:a/b.git')).toBe('git@github.com:a/b.git');
    expect(remoteUrl('/tmp/remote')).toBe('/tmp/remote');
  });
});

describe('gitEnv', () => {
  it('disables prompts and sets GIT_SSH_COMMAND only when secrets/id_antipod exists (AD-14)', () => {
    const { secrets } = setup();
    const without = gitEnv(secrets, { PATH: '/bin', GIT_SSH_COMMAND: 'ssh -i elsewhere' });
    expect(without['GIT_TERMINAL_PROMPT']).toBe('0');
    expect(without['GIT_SSH_COMMAND']).toBeUndefined();
    writeFileSync(join(secrets, 'id_antipod'), 'key', { mode: 0o600 });
    expect(gitEnv(secrets, { PATH: '/bin' })['GIT_SSH_COMMAND']).toBe(`ssh -i '${join(secrets, 'id_antipod')}' -o IdentitiesOnly=yes -o BatchMode=yes`);
  });
});

describe('firstErrorLine', () => {
  it('skips progress lines and prefers fatal/error lines', () => {
    expect(firstErrorLine("Cloning into bare repository 'x'...\nfatal: repository '/nope' does not exist\n")).toBe("fatal: repository '/nope' does not exist");
    expect(firstErrorLine('')).toBe('git failed');
  });
});

describe('gitReason (Owner decision 2026-12-18)', () => {
  it("prefers the remote's own lines, then a rejected ref's reason, then fatal/error over the generic push summary", () => {
    const refused = [
      'remote: protected branch: main',
      'To /tmp/remote',
      ' ! [remote rejected] antipod/2-rest-timer -> main (pre-receive hook declined)',
      "error: failed to push some refs to '/tmp/remote'",
    ].join('\n');
    expect(gitReason(refused)).toBe('protected branch: main');
    expect(gitReason(refused.split('\n').slice(1).join('\n'))).toBe('pre-receive hook declined');
    expect(gitReason(" ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to 'x'\nhint: Updates were rejected")).toBe('fetch first');
    expect(gitReason("remote: Enumerating objects: 5, done.\nremote: Total 3\nremote:\nerror: failed to push some refs to 'x'")).toBe("error: failed to push some refs to 'x'");
    expect(gitReason("Cloning into bare repository 'x'...\nfatal: repository '/nope' does not exist\n")).toBe("fatal: repository '/nope' does not exist");
    expect(gitReason("error: failed to push some refs to 'x'\nfatal: the remote end hung up")).toBe('fatal: the remote end hung up');
    expect(gitReason('')).toBe('git failed');
  });

  it("takes a host's error line over a banner, and a rejected ref with no reason or a remote failure", () => {
    expect(gitReason('remote: ----------------\nremote: error: GH006: Protected branch update failed for refs/heads/main.\nremote: ----------------')).toBe('error: GH006: Protected branch update failed for refs/heads/main.');
    expect(gitReason(" ! [remote failure]  a -> main (remote failed to report status)\nerror: failed to push some refs to 'x'")).toBe('remote failed to report status');
    expect(gitReason(" ! [remote rejected] a -> main\nerror: failed to push some refs to 'x'")).toBe('remote rejected');
  });

  it('remoteRefused: a remote line or a rejected ref is a refusal; a lost connection or progress alone is not', () => {
    expect(remoteRefused('remote: protected branch: main\nerror: failed to push some refs')).toBe(true);
    expect(remoteRefused(' ! [rejected] a -> main (fetch first)')).toBe(true);
    expect(remoteRefused("fatal: Could not read from remote repository.\nerror: failed to push some refs to 'x'")).toBe(false);
    expect(remoteRefused('remote: Enumerating objects: 3, done.\nremote:\nfatal: the remote end hung up unexpectedly')).toBe(false);
  });
});

describe('gitVerb', () => {
  it('skips --git-dir, -C and -c options and names worktree subcommands', () => {
    expect(gitVerb(['--git-dir', '/a/b.git', 'push', '--quiet', 'origin', 'x:y'])).toBe('push');
    expect(gitVerb(['-C', '/w', ...COMMIT_IDENTITY, 'commit', '-m', 'm'])).toBe('commit');
    expect(gitVerb(['--git-dir', '/a', 'worktree', 'add', '--quiet', '/p', 'b'])).toBe('worktree add');
    expect(gitVerb(['clone', '--bare', '--', 'url', '/dir'])).toBe('clone');
    expect(gitVerb(['--version'])).toBe('git');
  });
});

describe('GitRepo (temporary local remote, AD-24)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('kills a hung git and reports it as unreachable', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'antipod-fake-git-'));
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nsleep 30\n');
    chmodSync(join(bin, 'git'), 0o755);
    vi.stubEnv('PATH', `${bin}:${process.env['PATH'] ?? ''}`);
    const root = mkdtempSync(join(tmpdir(), 'antipod-git-'));
    const repo = new GitRepo({ dataDir: join(root, 'data'), secretsDir: join(root, 'secrets'), timeoutMs: 200 });
    const error = await repo.ensureClone('/nowhere', '.incoming-t').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoUnreachableError);
    expect((error as Error).message).toBe('repo not reachable: git timed out');
  });

  it('does not read a symlinked file as the file', async () => {
    const remote = createTempRemote();
    remote.commit({ 'real.yaml': validRecipe() });
    symlinkSync('real.yaml', join(remote.dir, 'antipod.yaml'));
    const sha = remote.commit({});
    const { repo } = setup();
    await repo.ensureClone(remote.dir, 'p');
    expect(await repo.readFile('p', sha, 'real.yaml')).toBe(validRecipe());
    expect(await repo.readFile('p', sha, 'antipod.yaml')).toBeUndefined();
  });

  it('adds a Task worktree over a stray plain directory at its path', async () => {
    const remote = createTempRemote();
    const base = remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, 'p');
    const stray = join(data, 'worktrees', 'p', '7');
    mkdirSync(stray, { recursive: true });
    writeFileSync(join(stray, 'junk'), 'x');
    expect(await repo.addTaskWorktree('p', 7, 'dark-mode', base)).toBe(stray);
    expect(git(stray, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('antipod/7-dark-mode');
    expect(existsSync(join(stray, 'junk'))).toBe(false);
  });

  it('pushes a Task Branch from its worktree through the bare clone to origin, forced; a refusing remote throws', async () => {
    const remote = createTempRemote();
    const base = remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo } = setup();
    await repo.ensureClone(remote.dir, 'p');
    const worktree = await repo.addTaskWorktree('p', 4, 'timer', base);
    await repo.commitInWorktree(worktree, { 'timer.txt': 'one\n' }, [], 'first');
    await repo.pushBranch('p', 'antipod/4-timer');
    expect(git(remote.dir, 'rev-parse', 'refs/heads/antipod/4-timer')).toBe(git(worktree, 'rev-parse', 'HEAD'));
    // A rewritten Branch still goes up: the Branch is Antipode's own (AD-5).
    git(worktree, '-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '--quiet', '--amend', '-m', 'rewritten');
    await repo.pushBranch('p', 'antipod/4-timer');
    expect(git(remote.dir, 'rev-parse', 'refs/heads/antipod/4-timer')).toBe(git(worktree, 'rev-parse', 'HEAD'));
    expect(git(remote.dir, 'rev-parse', 'main')).toBe(base);

    writeFileSync(join(remote.dir, '.git', 'hooks', 'pre-receive'), '#!/bin/sh\necho closed >&2\nexit 1\n', { mode: 0o755 });
    await repo.commitInWorktree(worktree, { 'timer.txt': 'two\n' }, [], 'second');
    await expect(repo.pushBranch('p', 'antipod/4-timer')).rejects.toThrow(/git .*push.* failed/);
  });

  it('clones bare with the origin refspec, and reads the Recipe at origin/main', async () => {
    const remote = createTempRemote();
    const sha = remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, '.incoming-1');
    const dir = join(data, 'repos', '.incoming-1.git');
    expect(git(dir, 'rev-parse', '--is-bare-repository')).toBe('true');
    expect(git(dir, 'config', '--get', 'remote.origin.fetch')).toBe(FETCH_REFSPEC);
    expect(() => git(dir, 'config', '--get', 'remote.origin.mirror')).toThrow();
    expect(await repo.mainSha('.incoming-1')).toBe(sha);
    expect(await repo.readFile('.incoming-1', sha, 'antipod.yaml')).toBe(validRecipe());
    expect(await repo.readFile('.incoming-1', sha, 'missing.yaml')).toBeUndefined();
  });

  it('reads main, not another branch or the remote HEAD', async () => {
    const remote = createTempRemote();
    const main = remote.commit({ 'antipod.yaml': validRecipe() });
    remote.commit({ 'antipod.yaml': 'name: Broken\n' }, 'feature');
    git(remote.dir, 'checkout', '--quiet', 'feature');
    const { repo } = setup();
    await repo.ensureClone(remote.dir, 'p');
    expect(await repo.mainSha('p')).toBe(main);
    expect(await repo.readFile('p', main, 'antipod.yaml')).toBe(validRecipe());
  });

  it('fetches new commits through the refspec', async () => {
    const remote = createTempRemote();
    remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo } = setup();
    await repo.ensureClone(remote.dir, 'p');
    const next = remote.commit({ 'antipod.yaml': validRecipe('renamed') });
    const other = remote.commit({ 'x.txt': 'x' }, 'topic');
    await repo.fetch('p');
    expect(await repo.mainSha('p')).toBe(next);
    expect(await repo.readFile('p', next, 'antipod.yaml')).toBe(validRecipe('renamed'));
    expect(await repo.readFile('p', other, 'x.txt')).toBe('x');
  });

  it('reports no main as undefined', async () => {
    const remote = createTempRemote('trunk');
    remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo } = setup();
    await repo.ensureClone(remote.dir, 'p');
    expect(await repo.mainSha('p')).toBeUndefined();
  });

  it('throws RepoUnreachableError with git\'s first error line and leaves nothing behind', async () => {
    const { repo, data } = setup();
    const missing = join(tmpdir(), 'antipod-no-such-remote');
    const error = await repo.ensureClone(missing, '.incoming-2').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RepoUnreachableError);
    expect((error as Error).message).toMatch(/^repo not reachable: fatal: /);
    expect(existsSync(join(data, 'repos', '.incoming-2.git'))).toBe(false);
  });

  it('promotes a staging clone, discards clones, and removes leftover staging clones', async () => {
    const remote = createTempRemote();
    remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, '.incoming-a');
    await repo.ensureClone(remote.dir, '.incoming-b');
    await repo.promote('.incoming-a', 'training');
    expect(existsSync(join(data, 'repos', 'training.git'))).toBe(true);
    expect(await repo.removeStaging()).toBe(1);
    expect(existsSync(join(data, 'repos', '.incoming-b.git'))).toBe(false);
    await repo.discard('training');
    expect(existsSync(join(data, 'repos', 'training.git'))).toBe(false);
  });

  it('creates the _main checkout and fast-forwards it', async () => {
    const remote = createTempRemote();
    const first = remote.commit({ 'antipod.yaml': validRecipe(), 'a.txt': '1' });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, 'p');
    expect(await repo.syncMain('p')).toBe(first);
    const main = join(data, 'worktrees', 'p', '_main');
    expect(readFileSync(join(main, 'a.txt'), 'utf8')).toBe('1');
    writeFileSync(join(main, 'stray.txt'), 'x');
    const second = remote.commit({ 'a.txt': '2' });
    await repo.fetch('p');
    expect(await repo.syncMain('p')).toBe(second);
    expect(readFileSync(join(main, 'a.txt'), 'utf8')).toBe('2');
    expect(existsSync(join(main, 'stray.txt'))).toBe(false);
    expect(git(main, 'rev-parse', 'HEAD')).toBe(second);
  });

  it('adds a Task worktree on its Branch, idempotently, and removes it keeping the Branch', async () => {
    const remote = createTempRemote();
    const base = remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, 'p');
    const path = await repo.addTaskWorktree('p', 12, 'rest-timer', base);
    expect(path).toBe(join(data, 'worktrees', 'p', '12'));
    expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('antipod/12-rest-timer');
    expect(git(path, 'rev-parse', 'HEAD')).toBe(base);
    expect(await repo.addTaskWorktree('p', 12, 'rest-timer', base)).toBe(path);
    mkdirSync(join(path, '.antipod-data'));
    writeFileSync(join(path, '.antipod-data', 'seed'), 'x');
    await repo.removeTaskWorktree('p', 12);
    expect(existsSync(path)).toBe(false);
    const clone = join(data, 'repos', 'p.git');
    expect(git(clone, 'rev-parse', 'refs/heads/antipod/12-rest-timer')).toBe(base);
    // Re-adding after removal checks the kept Branch out again.
    expect(await repo.addTaskWorktree('p', 12, 'rest-timer', base)).toBe(path);
    expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('antipod/12-rest-timer');
  });

  it('deleteTaskBranch removes the worktree, the local Branch and the remote Branch, leaves other Tasks alone, and is repeatable (AD-13)', async () => {
    const remote = createTempRemote();
    const base = remote.commit({ 'antipod.yaml': validRecipe() });
    const { repo, data } = setup();
    await repo.ensureClone(remote.dir, 'p');
    const path = await repo.addTaskWorktree('p', 1, 'bootstrap-recipe-check', base);
    await repo.addTaskWorktree('p', 12, 'rest-timer', base);
    await repo.pushBranch('p', 'antipod/1-bootstrap-recipe-check');
    await repo.pushBranch('p', 'antipod/12-rest-timer');
    await repo.deleteTaskBranch('p', 1);
    const clone = join(data, 'repos', 'p.git');
    expect(existsSync(path)).toBe(false);
    expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/heads/antipod', 'refs/remotes/origin/antipod').split('\n')).toEqual([
      'refs/heads/antipod/12-rest-timer',
      'refs/remotes/origin/antipod/12-rest-timer',
    ]);
    expect(git(remote.dir, 'branch', '--list', 'antipod/*')).toBe('antipod/12-rest-timer');
    expect(git(remote.dir, 'rev-parse', 'main')).toBe(base);
    // Already gone everywhere: nothing to do, no error.
    await repo.deleteTaskBranch('p', 1);
    // Gone on the remote only (someone deleted it there): the local Branch still goes.
    await repo.addTaskWorktree('p', 3, 'x', base);
    await repo.pushBranch('p', 'antipod/3-x');
    git(remote.dir, 'branch', '-D', 'antipod/3-x');
    await repo.deleteTaskBranch('p', 3);
    expect(git(clone, 'for-each-ref', '--format=%(refname)', 'refs/heads/antipod/3-x', 'refs/remotes/origin/antipod/3-x')).toBe('');
  });

  it('listTree lists the files under a directory at a SHA with their blob SHAs, symlinks excluded', async () => {
    const { repo } = setup();
    const remote = createTempRemote();
    const sha = remote.commit({ 'antipod.yaml': validRecipe(), '.antipod/inbox/a.yaml': 'goal: g\n', '.antipod/inbox/sub/b story.md': '# b\n', '.antipod/tasks/1.yaml': 'x\n' });
    symlinkSync('a.yaml', join(remote.dir, '.antipod', 'inbox', 'link.yaml'));
    const later = remote.commit({});
    await repo.ensureClone(remote.dir, 'training');
    const entries = await repo.listTree('training', later, '.antipod/inbox');
    expect(entries).toEqual([
      { path: '.antipod/inbox/a.yaml', blob_sha: git(remote.dir, 'rev-parse', `${sha}:.antipod/inbox/a.yaml`) },
      { path: '.antipod/inbox/sub/b story.md', blob_sha: git(remote.dir, 'rev-parse', `${sha}:.antipod/inbox/sub/b story.md`) },
    ]);
    expect(await repo.listTree('training', sha, '.antipod/missing')).toEqual([]);
  });

  it('commitInWorktree writes, removes and commits on the Branch; a repeat with nothing changed commits nothing', async () => {
    const { repo } = setup();
    const remote = createTempRemote();
    const sha = remote.commit({ 'antipod.yaml': validRecipe(), '.antipod/inbox/a.yaml': 'goal: g\n' });
    await repo.ensureClone(remote.dir, 'training');
    const worktree = await repo.addTaskWorktree('training', 3, 'dark-mode', sha);
    const files = { '.antipod/tasks/3.yaml': 'task: 3\n' };
    const inbox = [{ path: '.antipod/inbox/a.yaml', blob_sha: git(remote.dir, 'rev-parse', 'main:.antipod/inbox/a.yaml') }];
    const commit = await repo.commitInWorktree(worktree, files, inbox, 'antipod: contract v1');
    expect(commit).toBe(git(worktree, 'rev-parse', 'HEAD'));
    expect(git(worktree, 'log', '-1', '--format=%s %an')).toBe('antipod: contract v1 Antipode');
    expect(git(worktree, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['.antipod/tasks/3.yaml', 'antipod.yaml']);
    expect(await repo.commitInWorktree(worktree, files, inbox, 'antipod: contract v1')).toBeUndefined();
    expect(git(worktree, 'rev-list', '--count', 'HEAD')).toBe('2');
    await expect(repo.commitInWorktree(worktree, { '../escape.yaml': 'x' }, [], 'm')).rejects.toThrow(/outside the worktree/);
    // Something already staged in the worktree stays out of the contract commit.
    writeFileSync(join(worktree, 'stray.txt'), 'stray\n');
    git(worktree, 'add', 'stray.txt');
    await repo.commitInWorktree(worktree, { '.antipod/tasks/3.yaml': 'task: 3\nversion: 2\n' }, inbox, 'antipod: contract v2');
    expect(git(worktree, 'show', '--name-only', '--format=', 'HEAD')).toBe('.antipod/tasks/3.yaml');
    expect(git(worktree, 'diff', '--cached', '--name-only')).toBe('stray.txt');
  });

  it('commitInWorktree keeps an inbox file whose blob is not the imported one', async () => {
    const { repo } = setup();
    const remote = createTempRemote();
    remote.commit({ 'antipod.yaml': validRecipe(), '.antipod/inbox/a.yaml': 'goal: g\n' });
    const imported = git(remote.dir, 'rev-parse', 'main:.antipod/inbox/a.yaml');
    const sha = remote.commit({ '.antipod/inbox/a.yaml': 'goal: newer\n' });
    await repo.ensureClone(remote.dir, 'training');
    const worktree = await repo.addTaskWorktree('training', 3, 'dark-mode', sha);
    await repo.commitInWorktree(worktree, { '.antipod/tasks/3.yaml': 'task: 3\n' }, [{ path: '.antipod/inbox/a.yaml', blob_sha: imported }], 'antipod: contract v1');
    expect(git(worktree, 'show', '--name-only', '--format=', 'HEAD')).toBe('.antipod/tasks/3.yaml');
    expect(git(worktree, 'show', 'HEAD:.antipod/inbox/a.yaml')).toBe('goal: newer');
  });

  describe('Integration: rebase and fast-forward (AD-5, AD-13)', () => {
    async function branchOnMain(): Promise<{ remote: ReturnType<typeof createTempRemote>; repo: GitRepo; worktree: string; base: string }> {
      const remote = createTempRemote();
      const base = remote.commit({ 'antipod.yaml': validRecipe(), 'shared.txt': 'one\ntwo\nthree\n' });
      const { repo } = setup();
      await repo.ensureClone(remote.dir, 'p');
      const worktree = await repo.addTaskWorktree('p', 4, 'timer', base);
      await repo.commitInWorktree(worktree, { 'timer.txt': 'timer\n' }, [], 'add the timer');
      return { remote, repo, worktree, base };
    }

    it('isAncestor tells whether origin/main is already under the Branch', async () => {
      const { remote, repo } = await branchOnMain();
      expect(await repo.isAncestor('p', ORIGIN_MAIN, 'refs/heads/antipod/4-timer')).toBe(true);
      remote.commit({ 'other.txt': 'x' });
      await repo.fetch('p');
      expect(await repo.isAncestor('p', ORIGIN_MAIN, 'refs/heads/antipod/4-timer')).toBe(false);
      expect(await repo.isAncestor('p', 'refs/heads/antipod/4-timer', ORIGIN_MAIN)).toBe(false);
    });

    it('rebases the worktree on origin/main cleanly, keeping history linear', async () => {
      const { remote, repo, worktree } = await branchOnMain();
      const moved = remote.commit({ 'other.txt': 'x' });
      await repo.fetch('p');
      expect(await repo.rebaseWorktree('p', 4)).toEqual({ ok: true });
      expect(git(worktree, 'rev-parse', 'HEAD~1')).toBe(moved);
      expect(git(worktree, 'log', '-1', '--format=%s')).toBe('add the timer');
      expect(git(worktree, 'rev-list', '--merges', '--count', 'HEAD')).toBe('0');
    });

    it('a worktree with an uncommitted tracked change still rebases cleanly, keeping the change (autostash)', async () => {
      const { remote, repo, worktree } = await branchOnMain();
      writeFileSync(join(worktree, 'timer.txt'), 'timer, uncommitted\n');
      const moved = remote.commit({ 'other.txt': 'x' });
      await repo.fetch('p');
      expect(await repo.rebaseWorktree('p', 4)).toEqual({ ok: true });
      expect(git(worktree, 'rev-parse', 'HEAD~1')).toBe(moved);
      expect(readFileSync(join(worktree, 'timer.txt'), 'utf8')).toBe('timer, uncommitted\n');
    });

    it('a conflict lists the conflicted paths and aborts, leaving the Branch as it was', async () => {
      const { remote, repo, worktree } = await branchOnMain();
      await repo.commitInWorktree(worktree, { 'shared.txt': 'one\nTWO on the Branch\nthree\n' }, [], 'edit shared');
      const head = git(worktree, 'rev-parse', 'HEAD');
      remote.commit({ 'shared.txt': 'one\nTWO on main\nthree\n' });
      await repo.fetch('p');
      expect(await repo.rebaseWorktree('p', 4)).toEqual({ conflicts: ['shared.txt'] });
      expect(git(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(worktree, 'status', '--porcelain')).toBe('');
      expect(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('antipod/4-timer');
    });

    it('fast-forwards the remote main to the Branch and pushes it, never forced; main_moved when another merge landed', async () => {
      const { remote, repo, worktree } = await branchOnMain();
      expect(await repo.fastForwardMain('p', 'antipod/4-timer')).toBe('ok');
      const head = git(worktree, 'rev-parse', 'HEAD');
      expect(git(remote.dir, 'rev-parse', 'main')).toBe(head);
      expect(await repo.mainSha('p')).toBe(head);

      // Another merge moved main: no push, main keeps it (AD-5).
      await repo.commitInWorktree(worktree, { 'timer.txt': 'timer 2\n' }, [], 'second');
      const other = remote.commit({ 'other.txt': 'x' });
      expect(await repo.fastForwardMain('p', 'antipod/4-timer')).toBe('moved');
      expect(git(remote.dir, 'rev-parse', 'main')).toBe(other);
    });

    /** A pre-receive hook in the remote running `body` (sh) on every push. */
    function preReceive(remote: ReturnType<typeof createTempRemote>, body: string): void {
      const hook = join(remote.dir, '.git', 'hooks', 'pre-receive');
      writeFileSync(hook, `#!/bin/sh\n${body}\n`);
      chmodSync(hook, 0o755);
    }

    it('a push the remote refuses while main stays put throws the refusal; main is unchanged', async () => {
      const { remote, repo } = await branchOnMain();
      const before = git(remote.dir, 'rev-parse', 'main');
      preReceive(remote, 'echo "protected branch: main" >&2\nexit 1');
      // Cause first, no command line (Owner decision 2026-12-18).
      await expect(repo.fastForwardMain('p', 'antipod/4-timer')).rejects.toThrow(/^push to main refused: protected branch: main$/);
      expect(git(remote.dir, 'rev-parse', 'main')).toBe(before);
    });

    it('any other git failure reads `git <subcommand> failed: <reason>`, and the log keeps the command and stderr', async () => {
      const { data, secrets } = setup();
      const logged: Array<[string, Record<string, unknown>]> = [];
      const log = { debug: (f: Record<string, unknown>) => logged.push(['debug', f]), info() {}, warn: (f: Record<string, unknown>) => logged.push(['warn', f]), error() {} };
      const repo = new GitRepo({ dataDir: data, secretsDir: secrets, log });
      const failure = (await repo.addTaskWorktree('missing', 1, 'x', 'HEAD').then(
        () => new Error('resolved'),
        (error: unknown) => error,
      )) as Error;
      expect(failure.message).toMatch(/^git worktree prune failed: fatal: /);
      // No command line: the absolute clone path stays out of the message unless git's own reason names it.
      expect(failure.message).not.toContain('--git-dir');
      const warn = logged.find(([level]) => level === 'warn')![1];
      expect(warn).toMatchObject({ event: 'git_failed', args: expect.arrayContaining(['--git-dir', 'worktree', 'prune']) });
      expect(String(warn['stderr'])).not.toBe('');
      // A probe's failure is logged at debug, never warn.
      logged.length = 0;
      await expect(repo.mainSha('missing')).rejects.toThrow(/^git rev-parse failed: /);
      expect(logged.map(([level, fields]) => [level, fields['event']])).toEqual([['debug', 'git_failed']]);
    });

    it('a push git reports failed although the remote took it is ok: main holds the Branch (retro A2)', async () => {
      const { remote, repo, worktree } = await branchOnMain();
      const head = git(worktree, 'rev-parse', 'HEAD');
      // The remote lands the Branch on main, then answers with a failure, as a timed-out or cut push can.
      preReceive(remote, `env -u GIT_QUARANTINE_PATH git update-ref refs/heads/main ${head}\nexit 1`);
      expect(await repo.fastForwardMain('p', 'antipod/4-timer')).toBe('ok');
      expect(git(remote.dir, 'rev-parse', 'main')).toBe(head);
      expect(await repo.mainSha('p')).toBe(head);
    });

    it('a push refused because main moved after the ancestor check is main_moved, not an error', async () => {
      const { remote, repo } = await branchOnMain();
      // Another merge lands between the ancestor check and the push: the hook moves main, then refuses.
      const other = remote.commit({ 'other.txt': 'x' }, 'other');
      preReceive(remote, `env -u GIT_QUARANTINE_PATH git update-ref refs/heads/main ${other}\nexit 1`);
      expect(await repo.fastForwardMain('p', 'antipod/4-timer')).toBe('moved');
      expect(git(remote.dir, 'rev-parse', 'main')).toBe(other);
    });
  });
});
