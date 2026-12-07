import type { DatabaseSync } from "node:sqlite";

/**
 * Additive schema for the "collaboration & organisation" batch (mirrors
 * `migrations/0003_collab_org.sql`). D1 applies that file through
 * `wrangler d1 migrations apply`; a Node SQLite database (local server, every
 * contract test) has no migration bookkeeping, so the columns are added here
 * only when they are missing. Both paths converge on the same schema.
 */
export function ensureCollabSchema(db: DatabaseSync): void {
  const tableColumns = (table: string): string[] => {
    try {
      return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>)
        .map((row) => String(row.name ?? ""))
        .filter(Boolean);
    } catch {
      return [];
    }
  };

  const memoColumns = tableColumns("memos");
  if (memoColumns.length > 0) {
    if (!memoColumns.includes("folder")) {
      db.exec("ALTER TABLE memos ADD COLUMN folder TEXT NOT NULL DEFAULT ''");
    }
    if (!memoColumns.includes("pinned")) {
      db.exec("ALTER TABLE memos ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0");
    }
  }

  const tokenColumns = tableColumns("agent_tokens");
  if (tokenColumns.length > 0 && !tokenColumns.includes("expires_at")) {
    db.exec("ALTER TABLE agent_tokens ADD COLUMN expires_at TEXT");
  }

  db.exec(
    [
      "CREATE INDEX IF NOT EXISTS idx_memos_folder_updated ON memos(folder, updated_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_memos_pinned_updated ON memos(pinned, updated_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_memos_actor_updated ON memos(last_actor, updated_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_snapshots_created_at ON memo_snapshots(created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_comments_created_at ON comments(created_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_stats_created ON agent_api_stats(created_at)",
    ].join(";\n") + ";",
  );
}
