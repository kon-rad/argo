import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { vaultPath } from '@secondbrain/contracts/tasks';

/**
 * Scoped vault access for a task attempt. The contract grants read roots and write roots, relative to the
 * vault. Every operation here re-checks that: no absolute or traversing paths, no symlink anywhere on the
 * path, no hard-linked files, and writes only replace a file whose digest the caller saw.
 */
export type VaultScopeCode = 'invalid-path' | 'outside-scope' | 'symlink' | 'not-regular' | 'missing' | 'conflict';
export class VaultScopeError extends Error {
  constructor(public readonly code: VaultScopeCode, message: string) { super(message); }
}

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const within = (path: string, root: string) => path === root || path.startsWith(root + '/');

/** True when any root of one set contains, or is contained by, a root of the other. Used for concurrent write grants. */
export function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some(x => b.some(y => within(x, y) || within(y, x)));
}

export class ScopedVault {
  private real?: string;
  constructor(private readonly root: string, private readonly scope: { read: readonly string[]; write: readonly string[] }) {
    for (const path of [...scope.read, ...scope.write]) check(path);
  }

  private async base() {
    return this.real ??= await realpath(this.root);
  }

  /** Resolve a relative path to an absolute one after checking scope and that no component is a symlink. */
  private async resolve(rel: string, mode: 'read' | 'write'): Promise<string> {
    const path = check(rel);
    const roots = mode === 'read' ? [...this.scope.read, ...this.scope.write] : this.scope.write;
    if (!roots.some(root => within(path, root)))
      throw new VaultScopeError('outside-scope', `${path} is outside the granted ${mode} scope`);
    const base = await this.base();
    let current = base;
    for (const part of path.split('/')) {
      current = join(current, part);
      const stat = await lstat(current).catch(() => null);
      if (!stat) break;
      if (stat.isSymbolicLink()) throw new VaultScopeError('symlink', `${path} passes through a symbolic link`);
    }
    return join(base, path);
  }

  async read(rel: string): Promise<Buffer> {
    const absolute = await this.resolve(rel, 'read');
    const handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new VaultScopeError('missing', `${rel} does not exist`);
      if (error.code === 'ELOOP') throw new VaultScopeError('symlink', `${rel} is a symbolic link`);
      throw error;
    });
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1) throw new VaultScopeError('not-regular', `${rel} is not a plain single-link file`);
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  async digest(rel: string): Promise<string | null> {
    try { return sha256(await this.read(rel)); } catch (error) {
      if (error instanceof VaultScopeError && error.code === 'missing') return null;
      throw error;
    }
  }

  /**
   * Write `data` at `rel`. `expected` is the digest of the content the caller read, or null when the file must
   * not exist. A different current content is a conflict and nothing is written. Replacement is by atomic
   * rename under a lock file, so a reader never sees a partial file.
   */
  async write(rel: string, data: Buffer, expected: string | null): Promise<string> {
    const absolute = await this.resolve(rel, 'write');
    const directory = dirname(absolute);
    const base = await this.base();
    // Create missing directories one level at a time; a symlink swapped in mid-way is caught by the final real-path check.
    let current = base;
    for (const part of directory.slice(base.length + 1).split(sep).filter(Boolean)) {
      current = join(current, part);
      const stat = await lstat(current).catch(() => null);
      if (!stat) await mkdir(current);
      else if (!stat.isDirectory()) throw new VaultScopeError('not-regular', `${rel} has a non-directory parent`);
    }
    if (!within(await realpath(directory), base)) throw new VaultScopeError('outside-scope', `${rel} resolves outside the vault`);
    const lock = absolute + '.lock';
    const holder = await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new VaultScopeError('conflict', `${rel} is being written by another attempt`);
      throw error;
    });
    const temp = `${absolute}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      const current = await this.digest(rel);
      if (current !== expected) throw new VaultScopeError('conflict', `${rel} changed since it was read`);
      const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
      if (expected === null) await link(temp, absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new VaultScopeError('conflict', `${rel} was created by another writer`);
        throw error;
      });
      else await rename(temp, absolute);
      return sha256(data);
    } finally {
      await holder.close();
      await rm(lock, { force: true });
      await rm(temp, { force: true });
    }
  }

  /**
   * Copy every file under the read roots into `destination`, preserving relative paths, for a read-only
   * research workspace. A symlink or hard-linked file anywhere under a root fails the copy: the workspace
   * never contains anything that points outside the grant.
   */
  async copyReadable(destination: string): Promise<string[]> {
    const copied: string[] = [];
    const visit = async (rel: string): Promise<void> => {
      const absolute = await this.resolve(rel, 'read');
      const stat = await lstat(absolute).catch(() => null);
      if (!stat) throw new VaultScopeError('missing', `${rel} does not exist`);
      if (stat.isDirectory()) {
        for (const name of (await readdir(absolute)).sort()) await visit(rel + '/' + name);
        return;
      }
      const data = await this.read(rel);
      const target = join(destination, rel);
      await mkdir(dirname(target), { recursive: true });
      const file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o400);
      try { await file.writeFile(data); } finally { await file.close(); }
      copied.push(rel);
    };
    for (const root of [...this.scope.read].sort()) await visit(root);
    return copied;
  }
}

function check(rel: string): string {
  const parsed = vaultPath.safeParse(rel);
  if (!parsed.success) throw new VaultScopeError('invalid-path', 'Expected a normalised relative vault path');
  return parsed.data;
}
