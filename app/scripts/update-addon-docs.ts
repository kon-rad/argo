import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ALL_MANIFESTS } from '../server/src/features/registry.js';

const path = resolve(import.meta.dirname, '../../docs/addons.md');
const source = await readFile(path, 'utf8');
const table = ALL_MANIFESTS.map(({ name, summary, core, docs, cli }) => {
  const commands = cli.map(({ command }) => `\`${command}\``).join(', ') || '—';
  return `| [\`${name}\`](${docs.replace(/^docs\//, '')}) | ${core ? 'Core' : 'Add-on'} | ${summary.replaceAll('|', '\\|')} | ${commands} |`;
});
const start = '<!-- module-catalog:start -->';
const end = '<!-- module-catalog:end -->';
if (!source.includes(start) || !source.includes(end)) throw new Error('Add-on document catalog markers are missing');
const generated = source.replace(
  /<!-- module-catalog:start -->[\s\S]*?<!-- module-catalog:end -->/,
  () => [start, '', '| Module | Availability | Summary | Commands |', '|---|---|---|---|', ...table, '', end].join('\n'),
);
if (process.argv.includes('--check')) {
  if (generated !== source) throw new Error('docs/addons.md catalog changed; run npm run docs:addons');
} else if (generated !== source) {
  await writeFile(path, generated);
}
