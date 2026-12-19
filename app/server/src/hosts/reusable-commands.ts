import { constants } from 'node:fs';
import { access, chmod, copyFile, lstat, link, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const reusableCommandName = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
export const reusableCommandCatalog = z.strictObject({ commands: z.array(reusableCommandName).max(256) });

function directory(vault: string) {
  return join(vault, '.reusable-commands');
}

async function inspectDirectory(vault: string) {
  const dir = directory(vault);
  if (!(await lstat(dir)).isDirectory()) throw new Error('Expected a regular reusable commands directory');
  return dir;
}

export async function listReusableCommands(vault: string): Promise<string[]> {
  try {
    const dir = await inspectDirectory(vault);
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter(entry => entry.isFile() && reusableCommandName.safeParse(entry.name).success)
      .map(entry => entry.name).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function registerReusableCommand(vault: string, name: string, source: string) {
  reusableCommandName.parse(name);
  if (!(await lstat(source)).isFile()) throw new Error('Expected a regular script or executable');
  await mkdir(directory(vault), { recursive: true, mode: 0o700 });
  const dir = await inspectDirectory(vault);
  try {
    await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const staging = await mkdtemp(join(dir, '.register-'));
  try {
    const file = join(staging, 'command');
    await copyFile(source, file, constants.COPYFILE_EXCL);
    await chmod(file, 0o700);
    await link(file, join(dir, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function reusableCommandPath(vault: string, name: string) {
  reusableCommandName.parse(name);
  const file = join(await inspectDirectory(vault), name);
  if (!(await lstat(file)).isFile()) throw new Error('Expected a regular registered command');
  return file;
}

export async function executableReusableCommand(vault: string, name: string) {
  const file = await reusableCommandPath(vault, name);
  await access(file, constants.X_OK);
  return file;
}

export async function unregisterReusableCommand(vault: string, name: string) {
  await unlink(await reusableCommandPath(vault, name));
}

export async function reportReusableCommands(origin: string, token: string, vault: string) {
  const commands = (await listReusableCommands(vault)).slice(0, 256);
  const response = await fetch(new URL('/api/nodes/reusable-commands', origin), {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ commands }),
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  await response.body?.cancel();
  if (!response.ok && response.status !== 404) throw new Error('Catalog returned HTTP ' + response.status);
}
