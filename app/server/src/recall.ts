import { DEFAULT_RECALL_MIN_SIMILARITY, dedupeVaultHits, recallExcluded, recallFacts, recallMemoryFiles, shapeVaultHits, type RecallHit, type VaultSearchHit } from './org-powers.js';
import { defaultEmbeddingProvider, loadEmbeddingConfig } from './embeddings/factory.js';
import { hybridSearch } from './semantic.js';
import { search } from './search.js';
import { settings } from './settings.js';

/**
 * The vault arm of recall, shared by `secondbrain memory recall` and the org CLI's deprecated `recall`. It runs on the
 * app's own connection: the vault index is not the board, so the sb_org role has no grant on it.
 */

/** A search snippet as plain text for a model: no highlight tags, entities decoded (they cost tokens and mean nothing). */
export function plainSnippet(html: string): string {
  return html
    .replace(/<\/?(?:b|mark|em|strong)>/g, '')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * The vault side of recall: hybrid (keyword + vector) when embeddings are configured, else keyword, over-fetched and
 * filtered against the built-in, settings and environment exclusions.
 */
export async function recallVault(q: string, limit: number, env: NodeJS.ProcessEnv = process.env, extraExclude: string[] = []): Promise<RecallHit[]> {
  const envExclude = (env.ORG_RECALL_EXCLUDE ?? '').split(',').map((prefix) => prefix.trim()).filter(Boolean);
  const extra = [...settings().memory.exclude, ...envExclude, ...extraExclude];
  const floor = Number(env.ORG_RECALL_MIN_SIMILARITY);
  const minSimilarity = Number.isFinite(floor) && floor > 0 ? floor : DEFAULT_RECALL_MIN_SIMILARITY;
  let hits: VaultSearchHit[] = [];
  try {
    await loadEmbeddingConfig();
    hits = (await hybridSearch(q, { source: 'vault', limit: limit * 3, offset: 0, provider: defaultEmbeddingProvider(), minSimilarity })).results;
  } catch {
    try {
      hits = (await search(q, { source: 'vault', limit: limit * 3, offset: 0 })).results;
    } catch {
      return [];
    }
  }
  const kept = shapeVaultHits(hits.filter((h) => !recallExcluded(h.ref_path, extra)), limit, minSimilarity)
    .map((h) => ({ source: 'vault' as const, ref: h.ref_path, title: h.title ?? '', text: plainSnippet(h.snippet), score: Number(h.rank) }));
  return dedupeVaultHits(kept).slice(0, limit);
}

/** Combine recall arms in their existing order after the CLI selects the facts connection. */
export async function assembleRecallHits(
  query: string,
  vaultRoot: string,
  filters: { area?: string; limit: number },
  vaultHits: RecallHit[],
): Promise<RecallHit[]> {
  return [
    ...(await recallFacts(query, filters)),
    ...recallMemoryFiles(vaultRoot, query, Math.ceil(filters.limit / 2)),
    ...vaultHits,
  ];
}
