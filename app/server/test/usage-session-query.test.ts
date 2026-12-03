import { beforeEach, describe, expect, it, vi } from 'vitest';

const { query, transaction } = vi.hoisted(() => {
  const query = vi.fn();
  return { query, transaction: vi.fn(async (fn) => fn({ query })) };
});
vi.mock('../src/db.js', () => ({ withTransaction: transaction }));
import { sessionQuery } from '../src/usage/sessionQuery.js';

beforeEach(() => { query.mockReset(); transaction.mockClear(); });

describe('interactive session query policy', () => {
  it('disables JIT only inside the transaction before reading, preserving parameters and rows', async () => {
    const rows = { rows: [{ total: 2 }], rowCount: 1 };
    query.mockResolvedValueOnce({}).mockResolvedValueOnce(rows);
    const params = ['2026-01-01', 50];
    expect(await sessionQuery('SELECT $1, $2', params)).toBe(rows);
    expect(transaction).toHaveBeenCalledOnce();
    expect(query.mock.calls).toEqual([['SET LOCAL jit = off'], ['SELECT $1, $2', params]]);
  });

  it('propagates read failures to the transaction wrapper for rollback', async () => {
    const failure = new Error('read failed');
    query.mockResolvedValueOnce({}).mockRejectedValueOnce(failure);
    await expect(sessionQuery('SELECT broken')).rejects.toBe(failure);
  });

  it('does not issue a read if setting the transaction policy fails', async () => {
    query.mockRejectedValueOnce(new Error('setting failed'));
    await expect(sessionQuery('SELECT 1')).rejects.toThrow('setting failed');
    expect(query).toHaveBeenCalledOnce();
  });
});
