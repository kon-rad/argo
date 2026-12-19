import { mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { addonId, addonManifest } from '../shared/addons.js';
import { MODULE_NAMES } from '../server/src/modules.js';

const appRoot = resolve(import.meta.dirname, '..');
const root = join(appRoot, 'extensions');
const output = join(appRoot, 'dist', 'addon-catalog.json');
const directories = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT') return [];
  throw error;
});
const claimed = new Map<string, number>();
const entries = [];
for (const directory of directories.filter((item) => item.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
  const packageRoot = join(root, directory.name);
  const manifestFile = join(packageRoot, 'zovo-addon.json');
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestFile, 'utf8')) as unknown;
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Missing zovo-addon.json' : 'Unreadable zovo-addon.json';
    entries.push({ id: directory.name, directory: directory.name, reason });
    continue;
  }
  const idResult = addonId.safeParse((raw as { id?: unknown } | null)?.id);
  const id = idResult.success ? idResult.data : directory.name;
  claimed.set(id, (claimed.get(id) ?? 0) + 1);
  const parsed = addonManifest.safeParse(raw);
  let reason = '';
  if (!parsed.success) reason = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'manifest'}: ${issue.message}`).join('. ');
  if ((MODULE_NAMES as readonly string[]).includes(id) || ['help', 'list', 'status'].includes(id)) reason = 'Add-on ID is reserved';
  if (!reason && parsed.success) {
    const packagePath = await realpath(packageRoot);
    const entryPath = await realpath(join(packageRoot, parsed.data.entry)).catch(() => '');
    const entryStat = entryPath ? await stat(entryPath) : null;
    if (!entryPath.startsWith(packagePath + sep) || !entryStat?.isFile()) reason = 'Entry file must exist inside the package';
    else {
      entries.push({ id, directory: directory.name, manifest: parsed.data, entry: relative(appRoot, entryPath) });
      continue;
    }
  }
  entries.push({ id, directory: directory.name, reason });
}

const catalog = entries.map((entry) => (claimed.get(entry.id) ?? 0) > 1
  ? { id: entry.id, directory: entry.directory, reason: 'Duplicate add-on ID' }
  : entry);
await mkdir(resolve(output, '..'), { recursive: true });
const temporary = `${output}.${process.pid}`;
await writeFile(temporary, JSON.stringify(catalog, null, 2) + '\n');
await rename(temporary, output);
