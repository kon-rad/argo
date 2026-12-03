import type { QueryResultRow } from 'pg';
import { withTransaction } from '../db.js';

/**
 * Session reads expand provenance functions into hundreds of expressions. PostgreSQL's
 * cost estimate enables JIT, but compiling that plan costs seconds for a small page.
 * Keep the setting transaction-local so pooled connections and other workloads retain
 * their configured JIT policy, including when a query fails.
 */
export function sessionQuery<T extends QueryResultRow = QueryResultRow>(sql: string, params: readonly unknown[] = []) {
  return withTransaction(async (tx) => {
    await tx.query('SET LOCAL jit = off');
    return tx.query<T>(sql, params);
  });
}
