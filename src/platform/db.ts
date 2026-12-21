import pg from 'pg';

export interface Q {
  query<T = any>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number | null }>;
}

export class Db implements Q {
  readonly pool: pg.Pool;
  constructor(url: string) { this.pool = new pg.Pool({ connectionString: url, max: 20 }); }
  query<T = any>(text: string, params?: unknown[]) { return this.pool.query(text, params as any[]) as unknown as Promise<{ rows: T[]; rowCount: number | null }>; }
  async tx<T>(fn: (q: Q) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query('begin');
      const out = await fn({ query: (t, p) => c.query(t, p as any[]) as any });
      await c.query('commit');
      return out;
    } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  }
  end() { return this.pool.end(); }
}
