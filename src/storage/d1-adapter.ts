import type { SqlParam, StatementSpec, StorageAdapter, VectorAdapter, VectorMatch } from "./adapter.js";

export class D1StorageAdapter implements StorageAdapter {
  constructor(private readonly db: D1Database) {}

  async query<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql).bind(...params);
    const res = await stmt.all<T>();
    return res.results ?? [];
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = this.db.prepare(sql).bind(...params);
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async execute(sql: string, params: SqlParam[] = []): Promise<{ changes: number }> {
    const stmt = this.db.prepare(sql).bind(...params);
    const res = await stmt.run();
    return { changes: res.meta?.changes ?? 0 };
  }

  async batch(statements: StatementSpec[]): Promise<unknown[]> {
    const prepared = statements.map((s) => this.db.prepare(s.sql).bind(...(s.params ?? [])));
    const results = await this.db.batch(prepared);
    // Mirror NodeSqliteAdapter: a SELECT yields its rows, a write yields `{ changes }`.
    // (Callers relied on rows before; without the count a batched optimistic lock could not
    // tell "update applied" from "row vanished" and would silently answer 200.)
    return results.map((r, i) => (/^\s*(select|with)\b/i.test(statements[i].sql) ? (r.results ?? []) : { changes: r.meta?.changes ?? 0 }));
  }
}

export class CloudflareVectorAdapter implements VectorAdapter {
  constructor(
    private readonly index: VectorizeIndex,
    private readonly ai: Ai,
    private readonly model = "@cf/qwen/qwen3-embedding-0.6b",
  ) {}

  private async embed(text: string): Promise<number[]> {
    const res = (await this.ai.run(this.model as Parameters<Ai["run"]>[0], {
      text: [text.slice(0, 4000)],
    })) as { data?: number[][] };
    return res.data?.[0] ?? [];
  }

  async upsert(id: string, text: string, metadata?: Record<string, string>): Promise<void> {
    const values = await this.embed(text);
    if (values.length === 0) return;
    await this.index.upsert([{ id, values, metadata }]);
  }

  async search(query: string, topK = 5): Promise<VectorMatch[]> {
    const values = await this.embed(query);
    if (values.length === 0) return [];
    const res = await this.index.query(values, { topK, returnMetadata: "none" });
    return (res.matches ?? []).map((m) => ({ id: m.id, score: m.score }));
  }

  async delete(id: string): Promise<void> {
    await this.index.deleteByIds([id]);
  }
}
