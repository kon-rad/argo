import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, link, stat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScopedVault, scopesOverlap, VaultScopeError } from '../src/hosts/vault-scope.js';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let vault: string;
let outside: string;

beforeEach(async () => {
  vault = await mkdtemp(join(tmpdir(), 'sb-vault-'));
  outside = await mkdtemp(join(tmpdir(), 'sb-outside-'));
  await mkdir(join(vault, 'Areas/example/notes'), { recursive: true });
  await mkdir(join(vault, 'Areas/other'), { recursive: true });
  await writeFile(join(vault, 'Areas/example/a.md'), 'alpha');
  await writeFile(join(vault, 'Areas/example/notes/b.md'), 'bravo');
  await writeFile(join(vault, 'Areas/other/secret.md'), 'private');
  await writeFile(join(outside, 'target.md'), 'outside');
});
afterEach(async () => {
  await rm(vault, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

const code = async (action: Promise<unknown>) => action.then(() => 'ok', (error: unknown) => error instanceof VaultScopeError ? error.code : 'other');

describe('read scope', () => {
  it('reads inside a granted root and nowhere else', async () => {
    const scoped = new ScopedVault(vault, { read: ['Areas/example'], write: [] });
    expect((await scoped.read('Areas/example/notes/b.md')).toString()).toBe('bravo');
    expect(await code(scoped.read('Areas/other/secret.md'))).toBe('outside-scope');
    // A sibling whose name starts with the root's is not inside the root.
    await mkdir(join(vault, 'Areas/example-extra'));
    await writeFile(join(vault, 'Areas/example-extra/x.md'), 'x');
    expect(await code(scoped.read('Areas/example-extra/x.md'))).toBe('outside-scope');
  });

  it.each(['../outside/target.md', 'Areas/example/../other/secret.md', '/etc/passwd', 'Areas//example/a.md'])('rejects traversal %s', async path => {
    const scoped = new ScopedVault(vault, { read: ['Areas/example'], write: [] });
    expect(await code(scoped.read(path))).toBe('invalid-path');
  });

  it('rejects a grant that is itself a traversal', () => {
    expect(() => new ScopedVault(vault, { read: ['../x'], write: [] })).toThrow(VaultScopeError);
  });

  it('refuses a symlinked file, a symlinked directory and a symlinked root', async () => {
    await symlink(join(outside, 'target.md'), join(vault, 'Areas/example/link.md'));
    await symlink(outside, join(vault, 'Areas/example/dir'));
    await symlink(join(vault, 'Areas/other'), join(vault, 'Areas/aliased'));
    const scoped = new ScopedVault(vault, { read: ['Areas/example', 'Areas/aliased'], write: [] });
    expect(await code(scoped.read('Areas/example/link.md'))).toBe('symlink');
    expect(await code(scoped.read('Areas/example/dir/target.md'))).toBe('symlink');
    expect(await code(scoped.read('Areas/aliased/secret.md'))).toBe('symlink');
  });

  it('refuses a hard link, which would alias a file outside the grant', async () => {
    await link(join(vault, 'Areas/other/secret.md'), join(vault, 'Areas/example/hard.md'));
    expect(await code(new ScopedVault(vault, { read: ['Areas/example'], write: [] }).read('Areas/example/hard.md'))).toBe('not-regular');
  });
});

describe('research workspace copy', () => {
  it('copies only the granted roots, byte for byte', async () => {
    const destination = await mkdtemp(join(tmpdir(), 'sb-copy-'));
    const copied = await new ScopedVault(vault, { read: ['Areas/example'], write: [] }).copyReadable(destination);
    expect(copied).toEqual(['Areas/example/a.md', 'Areas/example/notes/b.md']);
    expect(await readFile(join(destination, 'Areas/example/a.md'), 'utf8')).toBe('alpha');
    expect(await readdir(join(destination, 'Areas'))).toEqual(['example']);
    await rm(destination, { recursive: true, force: true });
  });

  it('fails the whole copy when a symlink hides inside a granted root', async () => {
    await symlink(join(outside, 'target.md'), join(vault, 'Areas/example/notes/escape.md'));
    const destination = await mkdtemp(join(tmpdir(), 'sb-copy-'));
    expect(await code(new ScopedVault(vault, { read: ['Areas/example'], write: [] }).copyReadable(destination))).toBe('symlink');
    await rm(destination, { recursive: true, force: true });
  });
});

describe('write scope and conflicts', () => {
  const writer = () => new ScopedVault(vault, { read: ['Areas/other'], write: ['Areas/example'] });

  it('writes only inside a write root; a read root is not writable', async () => {
    expect(await code(writer().write('Areas/other/secret.md', Buffer.from('x'), sha('private')))).toBe('outside-scope');
    expect(await code(writer().write('Areas/example/c.md', Buffer.from('new'), null))).toBe('ok');
    expect(await readFile(join(vault, 'Areas/example/c.md'), 'utf8')).toBe('new');
    expect(await readFile(join(vault, 'Areas/other/secret.md'), 'utf8')).toBe('private');
  });

  it('creates missing directories inside the root and rejects writes through a symlink', async () => {
    await writer().write('Areas/example/deep/er/d.md', Buffer.from('deep'), null);
    expect(await readFile(join(vault, 'Areas/example/deep/er/d.md'), 'utf8')).toBe('deep');
    await symlink(outside, join(vault, 'Areas/example/exit'));
    expect(await code(writer().write('Areas/example/exit/pwned.md', Buffer.from('x'), null))).toBe('symlink');
    expect(await readdir(outside)).toEqual(['target.md']);
  });

  it('replaces a file only when its digest is the one the caller read', async () => {
    const scoped = writer();
    expect(await scoped.write('Areas/example/a.md', Buffer.from('alpha 2'), sha('alpha'))).toBe(sha('alpha 2'));
    // A second attempt that read the old version loses instead of overwriting.
    expect(await code(scoped.write('Areas/example/a.md', Buffer.from('other'), sha('alpha')))).toBe('conflict');
    expect(await readFile(join(vault, 'Areas/example/a.md'), 'utf8')).toBe('alpha 2');
  });

  it('refuses to create over an existing file and to write while another writer holds the lock', async () => {
    expect(await code(writer().write('Areas/example/a.md', Buffer.from('x'), null))).toBe('conflict');
    await writeFile(join(vault, 'Areas/example/a.md.lock'), '');
    expect(await code(writer().write('Areas/example/a.md', Buffer.from('x'), sha('alpha')))).toBe('conflict');
    expect(await readFile(join(vault, 'Areas/example/a.md'), 'utf8')).toBe('alpha');
  });

  it('leaves no lock or temporary file behind, and the final file keeps a private mode', async () => {
    await writer().write('Areas/example/e.md', Buffer.from('e'), null);
    await writer().write('Areas/example/e.md', Buffer.from('e2'), sha('e'));
    expect((await readdir(join(vault, 'Areas/example'))).sort()).toEqual(['a.md', 'e.md', 'notes']);
    expect((await stat(join(vault, 'Areas/example/e.md'))).mode & 0o077).toBe(0);
  });

  it('serialises two simultaneous writers from the same base: exactly one wins', async () => {
    const results = await Promise.all([
      code(writer().write('Areas/example/a.md', Buffer.from('one'), sha('alpha'))),
      code(writer().write('Areas/example/a.md', Buffer.from('two'), sha('alpha'))),
    ]);
    expect(results.sort()).toEqual(['conflict', 'ok']);
  });
});

describe('concurrent write grants', () => {
  it('detects overlapping roots in either direction', () => {
    expect(scopesOverlap(['Areas/example'], ['Areas/example/notes'])).toBe(true);
    expect(scopesOverlap(['Areas/example/notes'], ['Areas/example'])).toBe(true);
    expect(scopesOverlap(['Areas/example'], ['Areas/example-extra'])).toBe(false);
    expect(scopesOverlap([], ['Areas/example'])).toBe(false);
  });
});
