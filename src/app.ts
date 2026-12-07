import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import type { AiAdapter, StorageAdapter, VectorAdapter } from "./storage/adapter.js";
import type { BlobAdapter } from "./storage/blob-adapter.js";
import {
  blocksToMarkdown,
  buildStoreZip,
  diffBlocks,
  extractFrontmatterTags,
  extractHeadingsL1,
  extractSummaryL0,
  extractTags,
  extractTitle,
  extractWikilinks,
  markdownToBlocks,
  parseToonPayload,
  publicBlocks,
  sha256Hex,
  stripFrontmatter,
} from "./lib/note-utils.js";

export interface AppDeps {
  storage: StorageAdapter;
  vector?: VectorAdapter;
  ai?: AiAdapter;
  /** Optional attachment storage (R2 on Tier 1, local disk on Tier 2). */
  blob?: BlobAdapter;
  buildSha?: string;
  deployedAt?: string;
  readOnlyDemo?: boolean;
  /** Optional static token map for single-owner/dev mode when agent_tokens table is empty. */
  bootstrapTokens?: Record<string, { agentId: string; role: "read" | "write" | "admin" }>;
  /** P1-4 knobs for the AI query-expansion cache (defaults: 200 entries / 1h TTL / 200 per UTC day). */
  aiExpansionCacheMax?: number;
  aiExpansionCacheTtlMs?: number;
  aiExpansionDailyCap?: number;
}

interface MemoRow {
  id: string;
  content: string;
  title: string;
  summary_l0: string;
  headings_json: string;
  tags_json: string;
  version: number;
  last_actor: string;
  status: string;
  ingest_hash: string | null;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AuthIdentity {
  agentId: string;
  role: "read" | "write" | "admin";
}

type Variables = {
  auth: AuthIdentity;
};

const AGENT_GUIDE = [
  "# Braidlog — Team of Agents Guide",
  "1. Read cheap first: GET /api/v1/query?q=...&limit=5 returns 200-char L0 summaries.",
  "2. Layered page read: ?view=summary (L0) -> ?view=outline (L1) -> full (ETag/304).",
  "3. Identity comes from your Bearer token; optional X-Agent-Id must match it.",
  "4. Ingest JSON or compact TOON (`@tag1,tag2|markdown`) via POST /api/v1/ingest.",
  "5. Deduplication: repeated identical ingest content returns existing memo (dedup=1).",
  "6. Edits: PATCH /api/v1/pages/:id/blocks requires expected_version (optimistic lock).",
  "7. Soft-delete by default: DELETE /api/v1/pages/:id trashes note; ?hard=true is admin-only (403 otherwise).",
  "8. Restore anytime: POST /api/v1/pages/:id/restore brings trashed notes back.",
  "9. Semantic fallback: query runs FTS5 -> VectorAdapter -> AI synonym OR expansion.",
  "10. Temporal graph: POST /api/v1/graph/sync with single/multi cardinality & valid_until.",
  "11. MCP endpoint: POST /api/v1/mcp (initialize, tools/list, tools/call).",
  "12. OpenAPI spec: GET /api/v1/openapi.json.",
  "13. Bulk import: POST /api/v1/import (markdown/Obsidian/Notion files).",
  "14. Full backup: GET /api/v1/export/obsidian returns uncompressed ZIP.",
  "15. Errors follow `ERR|<code>` (e.g. ERR|unauthorized, ERR|version_conflict).",
  "16. Incremental diff: GET /api/v1/pages/:id?since_version=<N> returns only changed_blocks + removed_block_ids.",
  "17. Keyset paging: GET /api/v1/query?cursor=<updated_at>|<id> returns next_cursor (list mode; offset still works).",
  "18. Wikilinks: [[Note Title]] mentions auto-sync `wikilink` graph edges on ingest/PUT/PATCH/import.",
  "19. Compact list: GET /api/v1/query?format=toon works for both search and list mode (?q= optional).",
  "20. Who am I: GET /api/v1/auth/me returns your agent_id + role (read|write|admin).",
  "21. Tokens (admin): GET/POST /api/v1/tokens, PATCH/DELETE /api/v1/tokens/:id; the plaintext `bl_...` token is shown once; the last admin cannot be demoted or revoked.",
  "22. Trash: GET /api/v1/trash lists trashed notes; POST /api/v1/pages/:id/restore restores one; DELETE ?hard=true (admin) purges for good.",
  "23. History: GET /api/v1/pages/:id/history returns memo_snapshots newest first; restore a version with PUT /api/v1/pages/:id + expected_version.",
  "24. Comments: GET/POST /api/v1/pages/:id/comments (write+ to post; author = your token's agent id).",
].join("\n");

function errText(code: string, status: 400 | 401 | 403 | 404 | 409 | 500) {
  return { body: `ERR|${code}`, status };
}

/**
 * Rows touched by one statement of `storage.batch()`. Both adapters answer a write with the
 * affected-row count (`{ changes }`) and a SELECT with its rows, so a batch can carry the
 * optimistic-lock UPDATE and its conditional snapshot INSERT and still report a 409.
 */
function batchChanges(entry: unknown): number {
  if (entry && typeof entry === "object" && "changes" in (entry as Record<string, unknown>)) {
    const n = (entry as { changes?: unknown }).changes;
    return typeof n === "number" ? n : 0;
  }
  return Array.isArray(entry) ? entry.length : 0;
}

/**
 * Read-only endpoints an anonymous visitor may call **only** when READ_ONLY_DEMO=true.
 * Every write, delete, token/admin and telemetry route stays behind a Bearer token.
 * (`GET /api/v1/files/:key` is public in every mode: attachment keys are immutable UUIDs.)
 * Keep this list in sync with the public demo documented in the READMEs.
 */
const DEMO_PUBLIC_READ_PATHS: RegExp[] = [
  /^\/api(?:\/v1)?\/query$/,
  /^\/api(?:\/v1)?\/pages\/[^/]+$/,
  /^\/api(?:\/v1)?\/pages\/[^/]+\/history$/,
  /^\/api(?:\/v1)?\/pages\/[^/]+\/comments$/,
  /^\/api(?:\/v1)?\/graph\/[^/]+$/,
  /^\/api(?:\/v1)?\/export\/obsidian$/,
];

/**
 * Token issuance (`POST /api/v1/tokens`). A fresh token is `bl_` + 32 lowercase hex
 * characters (16 random bytes); only its SHA-256 hash is stored, and the plaintext is
 * returned exactly once. `agent_id` is human-chosen, so it is limited to a safe pattern
 * (letters/digits including Hangul, plus . _ @ : + - and spaces, max 64 chars).
 */
const TOKEN_PREFIX = "bl_";
const AGENT_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._@:+ -]{0,63}$/u;
const TOKEN_ROLES = new Set(["read", "write", "admin"]);
const MAX_COMMENT_BYTES = 32_768;

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isDemoPublicRead(method: string, path: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  return DEMO_PUBLIC_READ_PATHS.some((re) => re.test(path));
}

/** Attachment upload limits & safe-key rules. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** Single-note body cap for `POST /ingest` (K3): 1 MiB of Markdown is plenty for a note. */
const MAX_INGEST_BYTES = 1_048_576;
/** `/api/files/<key>` references inside note markdown (used when purging attachments). */
const FILE_REF_RE = /\/api(?:\/v1)?\/files\/([A-Za-z0-9._-]{1,200})/g;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,200}$/;
const INLINE_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
]);
const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  json: "application/json",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  hwp: "application/x-hwp",
  hwpx: "application/hwp+zip",
  zip: "application/zip",
};

/** Keep the stored key URL-safe: ASCII letters, digits, dot, dash, underscore. */
function safeFilename(raw: string): string {
  const base = (raw.split(/[\\/]/).pop() ?? "").normalize("NFKC");
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._]+/, "").slice(-80);
  return cleaned || "file";
}

/** Parse an opaque keyset cursor `"<updated_at>|<id>"`. Invalid cursors fall back to offset mode. */
function parseCursor(raw: string): { updatedAt: string; id: string } | null {
  if (!raw) return null;
  const idx = raw.indexOf("|");
  if (idx <= 0 || idx === raw.length - 1) return null;
  const updatedAt = raw.slice(0, idx);
  const id = raw.slice(idx + 1);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(updatedAt)) return null;
  if (id.length > 200) return null;
  return { updatedAt, id };
}

function mimeFromKey(key: string): string {
  const ext = key.includes(".") ? key.slice(key.lastIndexOf(".") + 1).toLowerCase() : "";
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

export function createSupernoteApp(deps: AppDeps) {
  const app = new OpenAPIHono<{ Variables: Variables }>();

  // --- P3 Wikilink auto-graph: keep `wikilink` edges in sync with [[Title]] mentions ---
  async function syncWikilinkEdges(memoId: string, markdown: string): Promise<{ added: number; removed: number }> {
    const targets = new Set<string>();
    for (const title of extractWikilinks(markdown)) {
      // K6: deterministic pick when several notes share a title (newest edit wins, id breaks ties).
      const target = await deps.storage.first<{ id: string }>(
        "SELECT id FROM memos WHERE LOWER(title) = LOWER(?) AND status != 'trashed' ORDER BY updated_at DESC, id ASC LIMIT 1",
        [title],
      );
      if (target && target.id !== memoId) targets.add(target.id);
    }
    const existing = await deps.storage.query<{ id: string; dst_id: string }>(
      "SELECT id, dst_id FROM edges WHERE src_id = ? AND rel = 'wikilink'",
      [memoId],
    );
    let removed = 0;
    for (const edge of existing) {
      if (!targets.has(edge.dst_id)) {
        await deps.storage.execute("DELETE FROM edges WHERE id = ?", [edge.id]);
        removed++;
      }
    }
    const kept = new Set(existing.filter((e) => targets.has(e.dst_id)).map((e) => e.dst_id));
    const now = new Date().toISOString();
    let added = 0;
    for (const dst of targets) {
      if (kept.has(dst)) continue;
      await deps.storage.execute(
        `INSERT INTO edges (id, src_id, rel, dst_id, cardinality, valid_from, valid_until, superseded_by, memo_id, created_at)
         VALUES (?, ?, 'wikilink', ?, 'multi', ?, NULL, NULL, ?, ?)`,
        [crypto.randomUUID(), memoId, dst, now, memoId, now],
      );
      added++;
    }
    return { added, removed };
  }

  /**
   * Inbound half of the wikilink graph: notes written before their target existed hold a
   * `[[Later]]` link that resolved to nothing. When that target is created (or restored),
   * re-sync each source note so the missing inbound edge appears.
   */
  async function syncInboundWikilinks(title: string, excludeId: string): Promise<number> {
    const needle = `[[${title.trim()}`;
    if (needle.length <= 2) return 0;
    const sources = await deps.storage.query<{ id: string; content: string }>(
      "SELECT id, content FROM memos WHERE status = 'normal' AND id != ? AND instr(lower(content), lower(?)) > 0",
      [excludeId, needle],
    );
    let added = 0;
    for (const src of sources) {
      added += (await syncWikilinkEdges(src.id, src.content)).added;
    }
    return added;
  }

  /**
   * A renamed target keeps its id, so edges survive, but sources that still say `[[Old Title]]`
   * must be re-resolved (their old mention no longer resolves) and sources that already say
   * `[[New Title]]` gain the edge.
   */
  async function syncRenamedWikilinks(memoId: string, newTitle: string): Promise<void> {
    const linked = await deps.storage.query<{ src_id: string }>(
      "SELECT src_id FROM edges WHERE dst_id = ? AND rel = 'wikilink'",
      [memoId],
    );
    for (const edge of linked) {
      const src = await deps.storage.first<{ id: string; content: string }>(
        "SELECT id, content FROM memos WHERE id = ? AND status = 'normal'",
        [edge.src_id],
      );
      if (src) await syncWikilinkEdges(src.id, src.content);
    }
    await syncInboundWikilinks(newTitle, memoId);
  }

  /**
   * K1: hashtags are derived from the body, so deleting `#old` must drop it. Tags that were
   * supplied explicitly (and never appeared as a hashtag) are the caller's, not the body's, so
   * they are carried over.
   */
  function computeTags(prevTagsJson: string, prevContent: string, nextContent: string): string[] {
    let prevTags: string[] = [];
    try {
      const parsed = JSON.parse(prevTagsJson || "[]") as unknown;
      if (Array.isArray(parsed)) prevTags = parsed.filter((t): t is string => typeof t === "string");
    } catch {
      prevTags = [];
    }
    const prevHashtags = new Set(extractTags(prevContent));
    const explicit = prevTags.filter((t) => !prevHashtags.has(t));
    return [...new Set([...explicit, ...extractTags(nextContent)])];
  }

  /** Keep `ingest_hash` matching the current body after edits; never collide with another note's hash (unique index). */
  async function resolveIngestHash(memoId: string, content: string): Promise<string | null> {
    const hash = await sha256Hex(content);
    const clash = await deps.storage.first<{ id: string }>(
      "SELECT id FROM memos WHERE ingest_hash = ? AND id != ?",
      [hash, memoId],
    );
    return clash ? null : hash;
  }

  // --- P1-4 AI query-expansion cache (in-memory, per isolate) + per-UTC-day cost cap ---
  const expansionCacheMax = deps.aiExpansionCacheMax ?? 200;
  const expansionCacheTtlMs = deps.aiExpansionCacheTtlMs ?? 3_600_000;
  const expansionDailyCap = deps.aiExpansionDailyCap ?? 200;
  const expansionCache = new Map<string, { keywords: string[]; expiresAt: number }>();
  let expansionDay = new Date().toISOString().slice(0, 10);
  let expansionCountToday = 0;

  async function expandQueryCached(
    rawQuery: string,
  ): Promise<{ keywords: string[]; source: "cache" | "ai" | "capped"; used_today: number; daily_cap: number }> {
    const key = rawQuery.toLowerCase().replace(/\s+/g, " ").trim();
    const now = Date.now();
    const cached = expansionCache.get(key);
    if (cached) {
      if (cached.expiresAt > now) {
        return { keywords: cached.keywords, source: "cache", used_today: expansionCountToday, daily_cap: expansionDailyCap };
      }
      expansionCache.delete(key);
    }
    const today = new Date().toISOString().slice(0, 10);
    if (today !== expansionDay) {
      expansionDay = today;
      expansionCountToday = 0;
    }
    if (expansionCountToday >= expansionDailyCap) {
      // Miss floods must not run up AI costs: serve the plain keyword result instead.
      return { keywords: [], source: "capped", used_today: expansionCountToday, daily_cap: expansionDailyCap };
    }
    expansionCountToday++;
    const keywords = deps.ai ? await deps.ai.expandQuery(rawQuery).catch(() => []) : [];
    if (expansionCache.size >= expansionCacheMax) {
      for (const [k, v] of expansionCache) {
        if (v.expiresAt <= now) expansionCache.delete(k);
      }
      while (expansionCache.size >= expansionCacheMax) {
        const oldest = expansionCache.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        expansionCache.delete(oldest);
      }
    }
    expansionCache.set(key, { keywords, expiresAt: now + expansionCacheTtlMs });
    return { keywords, source: "ai", used_today: expansionCountToday, daily_cap: expansionDailyCap };
  }

  // Per-agent byte telemetry middleware for /api/* and /api/v1/*
  app.use("/api/*", async (c, next) => {
    const reqBytes = Number(c.req.header("content-length") ?? 0);
    await next();
    const path = c.req.path;
    if (path.endsWith("/health") || path.endsWith("/openapi.json")) return;
    const auth = c.get("auth") as AuthIdentity | undefined;
    if (!auth) return; // Never burn DB writes on unauthenticated / 401 requests
    if (deps.readOnlyDemo) return;
    const agentId = auth.agentId;
    const cloned = c.res.clone();
    const resText = await cloned.text().catch(() => "");
    const resBytes = new TextEncoder().encode(resText).byteLength;
    try {
      await deps.storage.execute(
        `INSERT INTO agent_api_stats (agent_id, endpoint, method, status, req_bytes, res_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [agentId, path, c.req.method, c.res.status, reqBytes, resBytes, new Date().toISOString()],
      );
    } catch {
      // telemetry must never break API responses
    }
  });

  // Auth middleware for protected routes
  async function authenticate(
    c: {
      req: { header: (k: string) => string | undefined; method: string; path: string };
      set: (k: "auth", v: AuthIdentity) => void;
    },
    needWrite = false,
  ): Promise<Response | null> {
    if (deps.readOnlyDemo && needWrite) {
      return new Response("ERR|demo_read_only", { status: 403 });
    }
    const rawAuth = c.req.header("authorization") ?? "";
    const token = rawAuth.startsWith("Bearer ") ? rawAuth.slice(7).trim() : "";
    if (!token) {
      // READ_ONLY_DEMO only: let anonymous visitors (and agents) read public data
      // with a synthetic read-only identity. Never in a normal deployment.
      if (deps.readOnlyDemo && !needWrite && isDemoPublicRead(c.req.method, c.req.path)) {
        c.set("auth", { agentId: "demo-visitor", role: "read" });
        return null;
      }
      return new Response("ERR|unauthorized", { status: 401 });
    }
    const headerActor = c.req.header("x-agent-id")?.trim();
    if (deps.bootstrapTokens && Object.hasOwn(deps.bootstrapTokens, token)) {
      const entry = deps.bootstrapTokens[token];
      if (needWrite && entry.role === "read") {
        return new Response("ERR|forbidden_read_only_token", { status: 403 });
      }
      // Security: always derive identity from the verified token, never trust spoofable X-Agent-Id
      if (headerActor && headerActor !== entry.agentId) {
        return new Response("ERR|agent_id_mismatch", { status: 403 });
      }
      c.set("auth", { agentId: entry.agentId, role: entry.role });
      return null;
    }
    const hash = await sha256Hex(token);
    const row = await deps.storage.first<{ agent_id: string; role: "read" | "write" | "admin" }>(
      "SELECT agent_id, role FROM agent_tokens WHERE token_hash = ?",
      [hash],
    );
    if (!row) {
      return new Response("ERR|unauthorized", { status: 401 });
    }
    if (needWrite && row.role === "read") {
      return new Response("ERR|forbidden_read_only_token", { status: 403 });
    }
    if (headerActor && headerActor !== row.agent_id) {
      return new Response("ERR|agent_id_mismatch", { status: 403 });
    }
    c.set("auth", { agentId: row.agent_id, role: row.role });
    return null;
  }

  function registerApiRoutes(prefix: "/api/v1" | "/api") {
    // 1. Health
    const healthRoute = createRoute({
      method: "get",
      path: `${prefix}/health`,
      responses: {
        200: {
          description: "Health & build metadata",
          content: {
            "application/json": {
              schema: z.object({
                ok: z.boolean(),
                build_sha: z.string(),
                deployed_at: z.string(),
                read_only_demo: z.boolean(),
                blob_enabled: z.boolean(),
              }),
            },
          },
        },
      },
    });
    app.openapi(healthRoute, (c) =>
      c.json({
        ok: true,
        build_sha: deps.buildSha ?? "dev",
        deployed_at: deps.deployedAt ?? new Date().toISOString(),
        read_only_demo: Boolean(deps.readOnlyDemo),
        blob_enabled: Boolean(deps.blob),
      }),
    );

    // 2a. Who am I — the web UI asks once per token so it can show admin-only controls.
    app.get(`${prefix}/auth/me`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const auth = c.get("auth");
      return c.json({
        ok: true,
        agent_id: auth.agentId,
        role: auth.role,
        read_only_demo: Boolean(deps.readOnlyDemo),
      });
    });

    // 2b. Token management (admin only). The plaintext token is returned once, on creation;
    // every read path answers id/agent_id/role/created_at so a hash can never leak.
    const requireAdmin = async (c: {
      req: { header: (k: string) => string | undefined; method: string; path: string };
      set: (k: "auth", v: AuthIdentity) => void;
      get: (k: "auth") => AuthIdentity;
      text: (body: string, status: 403) => Response;
    }): Promise<Response | null> => {
      // A read-only demo never issues or lists tokens, whichever credential arrives.
      if (deps.readOnlyDemo) return c.text(errText("demo_read_only", 403).body, 403);
      // Authenticate as a plain read first, so a `read`/`write` token gets the honest
      // `admin_required` answer instead of `forbidden_read_only_token` on a GET.
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      if (c.get("auth").role !== "admin") return c.text(errText("admin_required", 403).body, 403);
      return null;
    };

    app.get(`${prefix}/tokens`, async (c) => {
      const adminErr = await requireAdmin(c);
      if (adminErr) return adminErr;
      const rows = await deps.storage.query<{ id: string; agent_id: string; role: string; created_at: string }>(
        "SELECT id, agent_id, role, created_at FROM agent_tokens ORDER BY created_at ASC, id ASC",
      );
      return c.json({ ok: true, total: rows.length, items: rows });
    });

    app.post(`${prefix}/tokens`, async (c) => {
      const adminErr = await requireAdmin(c);
      if (adminErr) return adminErr;
      const body = (await c.req.json().catch(() => null)) as { agent_id?: unknown; role?: unknown } | null;
      const agentId = typeof body?.agent_id === "string" ? body.agent_id.trim() : "";
      const role = body?.role;
      if (!agentId || agentId.length > 64 || !AGENT_ID_RE.test(agentId)) {
        return c.text(errText("invalid_agent_id", 400).body, 400);
      }
      if (typeof role !== "string" || !TOKEN_ROLES.has(role)) {
        return c.text(errText("invalid_role", 400).body, 400);
      }
      // `agent_tokens.agent_id` is UNIQUE: one live token per agent id. Rotating means
      // revoking the old token first, which never silently revives a leaked one.
      const clash = await deps.storage.first<{ id: string }>("SELECT id FROM agent_tokens WHERE agent_id = ?", [agentId]);
      if (clash) return c.text(errText("agent_exists", 409).body, 409);
      const token = `${TOKEN_PREFIX}${randomHex(16)}`;
      const tokenHash = await sha256Hex(token);
      const id = crypto.randomUUID();
      try {
        await deps.storage.execute(
          "INSERT INTO agent_tokens (id, agent_id, token_hash, role, created_at) VALUES (?, ?, ?, ?, ?)",
          [id, agentId, tokenHash, role, new Date().toISOString()],
        );
      } catch {
        return c.text(errText("agent_exists", 409).body, 409);
      }
      return c.json({ ok: true, id, agent_id: agentId, role, token }, 201);
    });

    app.patch(`${prefix}/tokens/:id`, async (c) => {
      const adminErr = await requireAdmin(c);
      if (adminErr) return adminErr;
      const id = c.req.param("id");
      const row = await deps.storage.first<{ id: string; agent_id: string; role: string }>(
        "SELECT id, agent_id, role FROM agent_tokens WHERE id = ?",
        [id],
      );
      if (!row) return c.text(errText("token_not_found", 404).body, 404);
      const body = (await c.req.json().catch(() => null)) as { role?: unknown } | null;
      const role = body?.role;
      if (typeof role !== "string" || !TOKEN_ROLES.has(role)) {
        return c.text(errText("invalid_role", 400).body, 400);
      }
      if (row.role === "admin" && role !== "admin") {
        const admins = await deps.storage.first<{ c: number }>(
          "SELECT COUNT(*) AS c FROM agent_tokens WHERE role = 'admin'",
        );
        if ((admins?.c ?? 0) <= 1) return c.text(errText("last_admin_protected", 409).body, 409);
      }
      await deps.storage.execute("UPDATE agent_tokens SET role = ? WHERE id = ?", [role, id]);
      return c.json({ ok: true, id: row.id, agent_id: row.agent_id, role });
    });

    app.delete(`${prefix}/tokens/:id`, async (c) => {
      const adminErr = await requireAdmin(c);
      if (adminErr) return adminErr;
      const id = c.req.param("id");
      const row = await deps.storage.first<{ id: string; agent_id: string; role: string }>(
        "SELECT id, agent_id, role FROM agent_tokens WHERE id = ?",
        [id],
      );
      if (!row) return c.text(errText("token_not_found", 404).body, 404);
      if (row.role === "admin") {
        const admins = await deps.storage.first<{ c: number }>(
          "SELECT COUNT(*) AS c FROM agent_tokens WHERE role = 'admin'",
        );
        if ((admins?.c ?? 0) <= 1) return c.text(errText("last_admin_protected", 409).body, 409);
      }
      await deps.storage.execute("DELETE FROM agent_tokens WHERE id = ?", [id]);
      return c.json({ ok: true, id: row.id, agent_id: row.agent_id, revoked: 1 });
    });

    // 2c. Trash — authenticated read+ only. Deliberately NOT a public demo path: a
    // deleted note is still the owner's data, and `READ_ONLY_DEMO` does not open it.
    app.get(`${prefix}/trash`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const rows = await deps.storage.query<{
        id: string;
        title: string;
        summary_l0: string;
        updated_at: string;
        last_actor: string;
        deleted_at: string | null;
      }>(
        "SELECT id, title, summary_l0, updated_at, last_actor, deleted_at FROM memos WHERE status = 'trashed' ORDER BY deleted_at DESC, updated_at DESC, id ASC",
      );
      return c.json({ ok: true, total: rows.length, items: rows });
    });

    // 2d. Version history — read+ (public in READ_ONLY_DEMO for a live note).
    app.get(`${prefix}/pages/:id/history`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!row) return c.text(errText("page_not_found", 404).body, 404);
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 200);
      const [countRows, items] = (await deps.storage.batch([
        { sql: "SELECT COUNT(*) AS c FROM memo_snapshots WHERE memo_id = ?", params: [id] },
        {
          sql: `SELECT id, version, content, reason, actor, created_at FROM memo_snapshots
                WHERE memo_id = ? ORDER BY version DESC, created_at DESC LIMIT ?`,
          params: [id, limit],
        },
      ])) as [Array<{ c: number }>, Array<Record<string, unknown>>];
      return c.json({
        ok: true,
        id,
        current: { version: row.version, title: row.title, updated_at: row.updated_at, last_actor: row.last_actor },
        total: countRows[0]?.c ?? items.length,
        limit,
        items,
      });
    });

    // 2e. Comments — read+ to list, write+ to post (the author is always the token identity).
    app.get(`${prefix}/pages/:id/comments`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const id = c.req.param("id");
      const memo = await deps.storage.first<{ id: string }>("SELECT id FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!memo) return c.text(errText("page_not_found", 404).body, 404);
      const items = await deps.storage.query<{
        id: string;
        content: string;
        author: string;
        created_at: string;
        updated_at: string;
      }>(
        "SELECT id, content, author, created_at, updated_at FROM comments WHERE memo_id = ? ORDER BY created_at ASC, id ASC",
        [id],
      );
      return c.json({ ok: true, id, total: items.length, items });
    });

    app.post(`${prefix}/pages/:id/comments`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const id = c.req.param("id");
      const memo = await deps.storage.first<{ id: string }>("SELECT id FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!memo) return c.text(errText("page_not_found", 404).body, 404);
      const body = (await c.req.json().catch(() => null)) as { content?: unknown } | null;
      if (typeof body?.content !== "string" || !body.content.trim()) {
        return c.text(errText("empty_content", 400).body, 400);
      }
      const content = body.content.trim();
      if (new TextEncoder().encode(content).byteLength > MAX_COMMENT_BYTES) {
        return c.text(errText("comment_too_large", 400).body, 400);
      }
      const comment = { id: crypto.randomUUID(), content, author: auth.agentId, created_at: new Date().toISOString() };
      await deps.storage.execute(
        "INSERT INTO comments (id, memo_id, content, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
        [comment.id, id, content, comment.author, comment.created_at, comment.created_at],
      );
      return c.json({ ok: true, id, comment }, 201);
    });

    // 3b. Attachments: upload (write token) & serve (public, immutable keys)
    app.post(`${prefix}/files`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      if (!deps.blob) return c.text("ERR|blob_not_configured", 501);
      const declared = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES + 1_048_576) {
        return c.text("ERR|file_too_large", 413);
      }
      let form: FormData;
      try {
        form = await c.req.formData();
      } catch {
        return c.text("ERR|invalid_multipart", 400);
      }
      const file = form.get("file") as unknown as File | string | null;
      if (!file || typeof file === "string") return c.text("ERR|missing_file", 400);
      if (file.size === 0) return c.text("ERR|empty_file", 400);
      if (file.size > MAX_UPLOAD_BYTES) return c.text("ERR|file_too_large", 413);
      const filename = safeFilename(file.name || "file");
      const key = `${crypto.randomUUID()}-${filename}`;
      const contentType = file.type && file.type.length < 200 ? file.type : mimeFromKey(filename);
      await deps.blob.put(key, await file.arrayBuffer(), contentType);
      return c.json(
        {
          ok: true,
          key,
          url: `${prefix}/files/${key}`,
          filename: file.name,
          content_type: contentType,
          size: file.size,
        },
        201,
      );
    });

    app.get(`${prefix}/files/:key`, async (c) => {
      const key = c.req.param("key") ?? "";
      if (!SAFE_KEY.test(key) || key.includes("..")) return c.text("ERR|invalid_key", 400);
      if (!deps.blob) return c.text("ERR|blob_not_configured", 501);
      const obj = await deps.blob.get(key);
      if (!obj) return c.text("ERR|file_not_found", 404);
      const inline = INLINE_MIME.has(obj.contentType);
      const nameOnly = key.length > 37 ? key.slice(37) : key;
      return c.body(obj.data, 200, {
        "Content-Type": inline ? obj.contentType : "application/octet-stream",
        "Content-Length": String(obj.data.byteLength),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${nameOnly.replace(/"/g, "")}"`,
      });
    });

    // 3c. Attachment delete (admin only; the demo is read-only).
    app.delete(`${prefix}/files/:key`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      if (auth.role !== "admin") return c.text("ERR|admin_required", 403);
      const key = c.req.param("key") ?? "";
      if (!SAFE_KEY.test(key) || key.includes("..")) return c.text("ERR|invalid_key", 400);
      if (!deps.blob) return c.text("ERR|blob_not_configured", 501);
      const obj = await deps.blob.get(key);
      if (!obj) return c.text("ERR|file_not_found", 404);
      await deps.blob.delete(key);
      return c.json({ ok: true, key, deleted: 1 });
    });

    // 2. Agent Guide
    app.get(`${prefix}/agent/guide`, (c) => c.text(AGENT_GUIDE));

    // 3. Ingest
    app.post(`${prefix}/ingest`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      // K3: refuse oversized bodies before buffering/parsing them.
      const declaredLen = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(declaredLen) && declaredLen > MAX_INGEST_BYTES) {
        return c.text("ERR|ingest_payload_too_large", 413);
      }
      const rawBody = await c.req.text();
      if (new TextEncoder().encode(rawBody).byteLength > MAX_INGEST_BYTES) {
        return c.text("ERR|ingest_payload_too_large", 413);
      }
      let content = "";
      let explicitTags: string[] = [];
      const actor = auth.agentId; // Always token-derived; never allow TOON/body actor spoofing

      const ct = c.req.header("content-type") ?? "";
      if (ct.includes("application/json")) {
        try {
          const body = JSON.parse(rawBody) as Record<string, unknown>;
          if (!body || typeof body !== "object" || Array.isArray(body)) {
            return c.text(errText("invalid_ingest_payload", 400).body, 400);
          }
          if (body.tags !== undefined && (!Array.isArray(body.tags) || !body.tags.every((t) => typeof t === "string"))) {
            return c.text(errText("invalid_tags", 400).body, 400);
          }
          explicitTags = (body.tags as string[] | undefined) ?? [];
          if (body.toon !== undefined) {
            if (typeof body.toon !== "string") return c.text(errText("invalid_ingest_payload", 400).body, 400);
            const parsed = parseToonPayload(body.toon);
            content = parsed.content;
            explicitTags = [...explicitTags, ...(parsed.tags ?? [])];
          } else {
            if (typeof body.content !== "string") return c.text(errText("invalid_ingest_payload", 400).body, 400);
            content = body.content;
          }
        } catch {
          return c.text(errText("invalid_json", 400).body, 400);
        }
      } else {
        const parsed = parseToonPayload(rawBody);
        content = parsed.content;
        explicitTags = parsed.tags ?? [];
      }

      const cleanContent = stripFrontmatter(content);
      if (!cleanContent) {
        return c.text(errText("empty_content", 400).body, 400);
      }

      const ingestHash = await sha256Hex(cleanContent);
      const existing = await deps.storage.first<{ id: string; version: number; status: string; content: string; tags_json: string }>(
        "SELECT id, version, status, content, tags_json FROM memos WHERE ingest_hash = ?",
        [ingestHash],
      );
      if (existing) {
        // K2: an identical body can still carry new explicit tags; merge them instead of
        // returning a dedup hit that silently drops the caller's tags.
        let tagsApplied = 0;
        let mergedTags: string[] | null = null;
        if (explicitTags.length > 0) {
          const prevTags = JSON.parse(existing.tags_json || "[]") as string[];
          mergedTags = [...new Set([...prevTags, ...explicitTags])];
          if (mergedTags.length !== prevTags.length) {
            await deps.storage.execute("UPDATE memos SET tags_json = ? WHERE id = ?", [JSON.stringify(mergedTags), existing.id]);
            tagsApplied = 1;
          }
        }
        const tagPatch = tagsApplied ? { tags_applied: 1 } : {};
        if (existing.status === "trashed") {
          await deps.storage.execute(
            "UPDATE memos SET status = 'normal', deleted_at = NULL, last_actor = ?, updated_at = ? WHERE id = ?",
            [actor, new Date().toISOString(), existing.id],
          );
          await syncWikilinkEdges(existing.id, existing.content).catch(() => ({ added: 0, removed: 0 }));
          await syncInboundWikilinks(extractTitle(existing.content), existing.id).catch(() => 0);
          return c.json({ ok: true, id: existing.id, version: existing.version, dedup: 1, restored: 1, ...tagPatch });
        }
        // Keep the graph honest even when dedup short-circuits the insert.
        await syncWikilinkEdges(existing.id, existing.content).catch(() => ({ added: 0, removed: 0 }));
        return c.json({ ok: true, id: existing.id, version: existing.version, dedup: 1, ...tagPatch });
      }

      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const title = extractTitle(cleanContent);
      const summaryL0 = extractSummaryL0(cleanContent);
      const headings = extractHeadingsL1(cleanContent);
      const tags = [...new Set([...explicitTags, ...extractTags(cleanContent)])];

      try {
        await deps.storage.execute(
          `INSERT INTO memos (id, content, title, summary_l0, headings_json, tags_json, version, last_actor, status, ingest_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'normal', ?, ?, ?)`,
          [id, cleanContent, title, summaryL0, JSON.stringify(headings), JSON.stringify(tags), actor, ingestHash, now, now],
        );
      } catch {
        const race = await deps.storage.first<{ id: string; version: number }>(
          "SELECT id, version FROM memos WHERE ingest_hash = ?",
          [ingestHash],
        );
        if (race) return c.json({ ok: true, id: race.id, version: race.version, dedup: 1 });
        return c.text(errText("ingest_failed", 500).body, 500);
      }

      if (deps.vector) {
        await deps.vector.upsert(id, `${title}\n${summaryL0}\n${cleanContent.slice(0, 2000)}`, { title }).catch(() => {});
      }
      await syncWikilinkEdges(id, cleanContent);
      // A source written before this note existed gains its inbound edge now.
      await syncInboundWikilinks(title, id).catch(() => 0);
      return c.json({ ok: true, id, version: 1, dedup: 0 }, 201);
    });

    // 4. Query (FTS5 -> Vector -> AI synonym OR fallback)
    app.get(`${prefix}/query`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;

      const q = (c.req.query("q") ?? "").trim();
      const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 10) || 10, 1), 50);
      const offset = Math.max(Number(c.req.query("offset") ?? 0) || 0, 0);
      const format = (c.req.query("format") ?? "json").toLowerCase();
      const cleanCell = (v: unknown) => String(v ?? "").replace(/[\r\n|]+/g, " ").trim();
      const toToon = (mode: string, total: number, echoOffset: number, rows: Array<Record<string, unknown>>) => {
        const header = `OK|mode=${mode}|total=${total}|limit=${limit}|offset=${echoOffset}`;
        return [header, ...rows.map((it) => `${cleanCell(it.id)}|${cleanCell(it.title)}|${cleanCell(it.summary_l0)}`)].join("\n");
      };

      if (!q) {
        // P1-5 keyset cursor `"<updated_at>|<id>"`; plain `offset` stays backwards-compatible.
        const cursor = parseCursor((c.req.query("cursor") ?? "").trim());
        const echoOffset = cursor ? 0 : offset;
        const listSql = cursor
          ? "SELECT id, title, summary_l0, tags_json, version, last_actor, updated_at FROM memos WHERE status = 'normal' AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT ?"
          : "SELECT id, title, summary_l0, tags_json, version, last_actor, updated_at FROM memos WHERE status = 'normal' ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?";
        const listParams = cursor
          ? [cursor.updatedAt, cursor.updatedAt, cursor.id, limit + 1]
          : [limit + 1, offset];
        const [cntRows, fetched] = (await deps.storage.batch([
          { sql: "SELECT COUNT(*) AS cnt FROM memos WHERE status = 'normal'", params: [] },
          { sql: listSql, params: listParams },
        ])) as [Array<{ cnt: number }>, Array<Record<string, unknown>>];
        const total = cntRows[0]?.cnt ?? 0;
        const hasMore = fetched.length > limit;
        const items = hasMore ? fetched.slice(0, limit) : fetched;
        const last = items[items.length - 1];
        const next_cursor = hasMore && last ? `${String(last.updated_at)}|${String(last.id)}` : null;
        if (format === "toon") {
          return c.body(toToon("list", total, echoOffset, items), 200, { "Content-Type": "text/plain; charset=utf-8" });
        }
        return c.json({ ok: true, mode: "list", total, limit, offset: echoOffset, next_cursor, items });
      }

      const tokens = q
        .split(/\s+/)
        .map((t) => t.replace(/["'*()]/g, "").trim())
        .filter(Boolean);

      // Step 1: FTS5 unicode61 / LIKE safe instr()
      let items: Array<Record<string, unknown>> = [];
      let total = 0;
      let mode = "keyword";

      if (tokens.length > 0) {
        const ftsExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
        try {
          // The page query is LIMIT/OFFSET-bounded, so its row count is a page size —
          // never the total. Count the whole match set in the same batch.
          const [countRows, ftsRows] = (await deps.storage.batch([
            {
              sql: `SELECT COUNT(*) AS cnt
                    FROM memos_fts f
                    JOIN memos m ON m.id = f.memo_id
                    WHERE memos_fts MATCH ? AND m.status = 'normal'`,
              params: [ftsExpr],
            },
            {
              sql: `SELECT m.id, m.title, m.summary_l0, m.tags_json, m.version, m.last_actor, m.updated_at
                    FROM memos_fts f
                    JOIN memos m ON m.id = f.memo_id
                    WHERE memos_fts MATCH ? AND m.status = 'normal'
                    ORDER BY bm25(memos_fts)
                    LIMIT ? OFFSET ?`,
              params: [ftsExpr, limit, offset],
            },
          ])) as [Array<{ cnt: number }>, Array<Record<string, unknown>>];
          const ftsTotal = countRows[0]?.cnt ?? 0;
          // Keep mode=fts even when this page is past the last hit (offset > total):
          // a non-zero total must not fall through to the LIKE/vector fallbacks.
          if (ftsTotal > 0) {
            items = ftsRows;
            total = ftsTotal;
            mode = "fts";
          }
        } catch {
          // FTS5 table/module absent: fall back to instr()
        }
      }

      // LIKE fallback stays unfiltered only while nothing matched at all.
      if (total === 0 && tokens.length > 0) {
        const where = tokens.map(() => "(instr(lower(content), lower(?)) > 0 OR instr(lower(title), lower(?)) > 0)").join(" AND ");
        const params = tokens.flatMap((t) => [t, t]);
        const [cntRows, listRows] = (await deps.storage.batch([
          { sql: `SELECT COUNT(*) AS cnt FROM memos WHERE status = 'normal' AND ${where}`, params },
          {
            sql: `SELECT id, title, summary_l0, tags_json, version, last_actor, updated_at FROM memos WHERE status = 'normal' AND ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
            params: [...params, limit, offset],
          },
        ])) as [Array<{ cnt: number }>, Array<Record<string, unknown>>];
        items = listRows;
        total = cntRows[0]?.cnt ?? 0;
      }

      // Step 2: VectorAdapter fallback, paged in vector-score order (only when keyword search found nothing).
      if (total === 0 && deps.vector) {
        const topK = Math.min(limit + offset, 50);
        const matches = await deps.vector.search(q, topK).catch(() => []);
        const seen = new Set<string>();
        const ranked = [...matches]
          .sort((a, b) => b.score - a.score)
          .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
        if (ranked.length > 0) {
          const ids = ranked.map((m) => m.id);
          const ph = ids.map(() => "?").join(",");
          const rows = await deps.storage.query<Record<string, unknown>>(
            `SELECT id, title, summary_l0, tags_json, version, last_actor, updated_at FROM memos WHERE status = 'normal' AND id IN (${ph})`,
            ids,
          );
          // `IN (...)` rows come back in table order: re-apply score order, then page.
          const byId = new Map(rows.map((row) => [String(row.id), row]));
          const ordered = ids
            .map((id) => byId.get(id))
            .filter((row): row is Record<string, unknown> => Boolean(row));
          total = ordered.length;
          if (total > 0) {
            items = ordered.slice(offset, offset + limit);
            mode = "semantic";
          }
        }
      }

      // Step 3: AI synonym expansion — counted and paged, and valid at any offset when nothing else matched.
      let expansionInfo: { source: string; used_today: number; daily_cap: number } | null = null;
      if (total === 0 && deps.ai) {
        const expansion = await expandQueryCached(q);
        expansionInfo = { source: expansion.source, used_today: expansion.used_today, daily_cap: expansion.daily_cap };
        const synonyms = expansion.keywords;
        if (synonyms.length > 0) {
          const where = synonyms.map(() => "(instr(lower(content), lower(?)) > 0 OR instr(lower(title), lower(?)) > 0)").join(" OR ");
          const params = synonyms.flatMap((s) => [s, s]);
          const [countRows, rows] = (await deps.storage.batch([
            { sql: `SELECT COUNT(*) AS cnt FROM memos WHERE status = 'normal' AND (${where})`, params },
            {
              sql: `SELECT id, title, summary_l0, tags_json, version, last_actor, updated_at FROM memos WHERE status = 'normal' AND (${where}) ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
              params: [...params, limit, offset],
            },
          ])) as [Array<{ cnt: number }>, Array<Record<string, unknown>>];
          total = countRows[0]?.cnt ?? 0;
          if (total > 0) {
            items = rows;
            mode = "semantic";
          }
        }
      }

      if (format === "toon") {
        return c.body(toToon(mode, total, offset, items), 200, { "Content-Type": "text/plain; charset=utf-8" });
      }
      return c.json({
        ok: true,
        mode,
        total,
        limit,
        offset,
        ...(expansionInfo ? { ai_expansion: expansionInfo } : {}),
        items,
      });
    });

    // 5. Read Page (ETag/304, view=summary|outline|full, include=content_md|blocks|all)
    app.get(`${prefix}/pages/:id`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;

      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ?", [id]);
      // M1: trashed notes are never served by a read endpoint. (`?reason=delete` used to
      // bypass this and leaked deleted notes to any reader.) Restore is the only way back.
      if (!row || row.status === "trashed") {
        return c.text(errText("page_not_found", 404).body, 404);
      }

      const etag = `"v${row.version}-${row.updated_at}"`;

      // P2-9 Incremental block diff: `?since_version=<N>` returns only the blocks that changed.
      let diffFallback: string | null = null;
      const sinceRaw = (c.req.query("since_version") ?? "").trim();
      if (/^\d+$/.test(sinceRaw) && Number(sinceRaw) > 0) {
        const sinceVersion = Number(sinceRaw);
        const currentBlocks = markdownToBlocks(row.content);
        if (sinceVersion >= row.version) {
          return c.json(
            {
              id: row.id,
              version: row.version,
              since_version: sinceVersion,
              mode: "diff",
              changed_blocks: [],
              removed_block_ids: [],
              unchanged_count: currentBlocks.length,
            },
            200,
            { ETag: etag },
          );
        }
        const snapshot = await deps.storage.first<{ content: string }>(
          "SELECT content FROM memo_snapshots WHERE memo_id = ? AND version = ? ORDER BY created_at DESC LIMIT 1",
          [id, sinceVersion],
        );
        if (snapshot) {
          const diff = diffBlocks(snapshot.content, row.content);
          return c.json(
            {
              id: row.id,
              version: row.version,
              since_version: sinceVersion,
              mode: "diff",
              changed_blocks: publicBlocks(diff.changed_blocks),
              removed_block_ids: diff.removed_block_ids,
              unchanged_count: diff.unchanged_count,
            },
            200,
            { ETag: etag },
          );
        }
        diffFallback = "snapshot_not_found";
      }

      const inm = c.req.header("if-none-match") ?? "";
      const normEtag = etag.replace(/^W\//i, "");
      if (
        inm
          .split(",")
          .map((s) => s.trim().replace(/^W\//i, ""))
          .some((s) => s === "*" || s === normEtag)
      ) {
        return c.body(null, 304, { ETag: etag });
      }
      c.header("ETag", etag);

      const view = c.req.query("view") ?? "full";
      if (view === "summary") {
        return c.json({ id: row.id, title: row.title, summary_l0: row.summary_l0, version: row.version, last_actor: row.last_actor });
      }
      if (view === "outline") {
        return c.json({ id: row.id, title: row.title, headings: JSON.parse(row.headings_json || "[]"), version: row.version });
      }

      const include = c.req.query("include") ?? "content_md";
      const res: Record<string, unknown> = {
        id: row.id,
        title: row.title,
        version: row.version,
        last_actor: row.last_actor,
        status: row.status,
        updated_at: row.updated_at,
      };
      if (include === "content_md" || include === "all") res.content_md = row.content;
      if (include === "blocks" || include === "all") res.blocks = publicBlocks(markdownToBlocks(row.content));
      if (diffFallback) res.diff_fallback = diffFallback;
      return c.json(res);
    });

    // 6. Patch Blocks (optimistic locking)
    app.patch(`${prefix}/pages/:id/blocks`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!row) return c.text(errText("page_not_found", 404).body, 404);

      const body = (await c.req.json().catch(() => null)) as {
        expected_version?: number;
        ops?: Array<{ op: "replace" | "insert" | "delete"; target: string; position?: "before" | "after"; text?: string }>;
      } | null;
      if (!body || typeof body.expected_version !== "number" || !Array.isArray(body.ops)) {
        return c.text(errText("invalid_patch_payload", 400).body, 400);
      }
      // An empty op list or an unknown op used to bump the version with no visible change.
      const PATCH_OPS = new Set(["replace", "insert", "delete"]);
      if (body.ops.length === 0 || !body.ops.every((op) => op && typeof op.op === "string" && PATCH_OPS.has(op.op))) {
        return c.text(errText("invalid_patch_payload", 400).body, 400);
      }
      if (body.expected_version !== row.version) {
        return c.text(errText("version_conflict", 409).body, 409);
      }

      const blocks = markdownToBlocks(row.content);
      for (const op of body.ops) {
        const idx = blocks.findIndex((b) => b.id === op.target);
        if (idx === -1) return c.text(errText("invalid_target", 400).body, 400);
        if (op.op === "replace") {
          // Drop `raw` so the edited text is re-rendered; keep `sep` so spacing survives.
          blocks[idx] = { ...blocks[idx], text: op.text ?? "", raw: undefined };
        } else if (op.op === "delete") {
          blocks.splice(idx, 1);
        } else if (op.op === "insert") {
          const newBlocks = markdownToBlocks(op.text ?? "");
          // Fresh ids start after every existing id: `b0` from the snippet must never
          // collide with the current `b0`, or a later op in this request could edit
          // the wrong block (get-original-id lookup stays intact).
          const maxId = blocks.reduce((max, b) => {
            const n = Number(b.id.slice(1));
            return Number.isFinite(n) ? Math.max(max, n) : max;
          }, -1);
          const pos = op.position === "before" ? idx : idx + 1;
          blocks.splice(
            pos,
            0,
            ...newBlocks.map((b, i) => ({ ...b, id: `b${maxId + 1 + i}` })),
          );
        }
      }

      const nextContent = blocksToMarkdown(blocks);
      // A patch that leaves nothing behind would erase the note without saying so; PUT
      // refuses empty content, so PATCH must match it (`ERR|empty_content`).
      if (!nextContent.trim()) return c.text(errText("empty_content", 400).body, 400);
      const nextTitle = extractTitle(nextContent);
      const nextVersion = row.version + 1;
      const now = new Date().toISOString();
      const nextTags = computeTags(row.tags_json, row.content, nextContent);
      const nextHash = await resolveIngestHash(id, nextContent);

      // Optimistic lock and history stay in one transaction: the snapshot only inserts when
      // the guarded UPDATE applied, so a failed write can never leave a stray snapshot behind.
      const patchRes = await deps.storage.batch([
        {
          sql: `UPDATE memos SET content = ?, title = ?, summary_l0 = ?, headings_json = ?, tags_json = ?, version = ?, last_actor = ?, updated_at = ?, ingest_hash = ?
                WHERE id = ? AND version = ? AND status != 'trashed'`,
          params: [
            nextContent,
            nextTitle,
            extractSummaryL0(nextContent),
            JSON.stringify(extractHeadingsL1(nextContent)),
            JSON.stringify(nextTags),
            nextVersion,
            auth.agentId,
            now,
            nextHash,
            id,
            body.expected_version,
          ],
        },
        {
          sql: `INSERT INTO memo_snapshots (id, memo_id, version, content, reason, actor, created_at)
                SELECT ?, ?, ?, ?, 'patch', ?, ?
                WHERE EXISTS (SELECT 1 FROM memos WHERE id = ? AND version = ? AND status != 'trashed')`,
          params: [crypto.randomUUID(), id, row.version, row.content, auth.agentId, now, id, nextVersion],
        },
      ]);
      if (batchChanges(patchRes[0]) === 0) {
        return c.text(errText("version_conflict", 409).body, 409);
      }
      await syncWikilinkEdges(id, nextContent);
      if (nextTitle !== row.title) await syncRenamedWikilinks(id, nextTitle);
      if (deps.vector) {
        await deps.vector.upsert(id, `${extractTitle(nextContent)}\n${nextContent}`, { status: "normal" }).catch(() => {});
      }

      return c.json({ ok: true, id, version: nextVersion });
    });

    // 6b. Replace Full Markdown (optimistic locking)
    app.put(`${prefix}/pages/:id`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!row) return c.text(errText("page_not_found", 404).body, 404);

      const body = (await c.req.json().catch(() => null)) as {
        expected_version?: number;
        content?: unknown;
        content_md?: unknown;
      } | null;
      const raw = body?.content_md ?? body?.content;
      if (!body || typeof body.expected_version !== "number" || typeof raw !== "string" || !raw.trim()) {
        return c.text(errText("invalid_patch_payload", 400).body, 400);
      }
      if (body.expected_version !== row.version) {
        return c.text(errText("version_conflict", 409).body, 409);
      }

      const nextContent = stripFrontmatter(raw);
      const nextTitle = extractTitle(nextContent);
      const nextVersion = row.version + 1;
      const now = new Date().toISOString();
      const nextTags = computeTags(row.tags_json, row.content, nextContent);
      const nextHash = await resolveIngestHash(id, nextContent);

      // See PATCH above: the optimistic lock and its history snapshot commit together.
      const putRes = await deps.storage.batch([
        {
          sql: `UPDATE memos SET content = ?, title = ?, summary_l0 = ?, headings_json = ?, tags_json = ?, version = ?, last_actor = ?, updated_at = ?, ingest_hash = ?
                WHERE id = ? AND version = ? AND status != 'trashed'`,
          params: [
            nextContent,
            nextTitle,
            extractSummaryL0(nextContent),
            JSON.stringify(extractHeadingsL1(nextContent)),
            JSON.stringify(nextTags),
            nextVersion,
            auth.agentId,
            now,
            nextHash,
            id,
            body.expected_version,
          ],
        },
        {
          sql: `INSERT INTO memo_snapshots (id, memo_id, version, content, reason, actor, created_at)
                SELECT ?, ?, ?, ?, 'edit', ?, ?
                WHERE EXISTS (SELECT 1 FROM memos WHERE id = ? AND version = ? AND status != 'trashed')`,
          params: [crypto.randomUUID(), id, row.version, row.content, auth.agentId, now, id, nextVersion],
        },
      ]);
      if (batchChanges(putRes[0]) === 0) {
        return c.text(errText("version_conflict", 409).body, 409);
      }
      await syncWikilinkEdges(id, nextContent);
      if (nextTitle !== row.title) await syncRenamedWikilinks(id, nextTitle);
      if (deps.vector) {
        await deps.vector.upsert(id, `${extractTitle(nextContent)}\n${nextContent}`, { status: "normal" }).catch(() => {});
      }

      return c.json({ ok: true, id, version: nextVersion });
    });

    // 7. Soft Delete (hard=true allowed only for owner/admin) & Restore
    app.delete(`${prefix}/pages/:id`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const id = c.req.param("id");
      if (c.req.query("hard") === "true") {
        if (auth.role !== "admin") {
          return c.text(errText("hard_delete_forbidden", 403).body, 403);
        }
        const exists = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ?", [id]);
        if (!exists) return c.text(errText("page_not_found", 404).body, 404);
        // M4: remember which attachments this note pointed at before its body is gone.
        const fileKeys = new Set<string>();
        for (const m of exists.content.matchAll(FILE_REF_RE)) fileKeys.add(m[1]);
        await deps.storage.batch([
          { sql: "DELETE FROM memo_snapshots WHERE memo_id = ?", params: [id] },
          { sql: "DELETE FROM comments WHERE memo_id = ?", params: [id] },
          { sql: "DELETE FROM edges WHERE memo_id = ? OR src_id = ? OR dst_id = ?", params: [id, id, id] },
          { sql: "DELETE FROM memos WHERE id = ?", params: [id] },
        ]);
        if (deps.vector) await deps.vector.delete(id).catch(() => {});
        // Only purge blobs no other note still references (trashed notes count: they can come back).
        let filesDeleted = 0;
        if (deps.blob && fileKeys.size > 0) {
          for (const key of fileKeys) {
            const refs = await deps.storage.first<{ c: number }>(
              "SELECT COUNT(*) AS c FROM memos WHERE instr(content, ?) > 0",
              [key],
            );
            if ((refs?.c ?? 0) > 0) continue;
            try {
              await deps.blob.delete(key);
              filesDeleted++;
            } catch {
              // a missing blob must not fail the purge
            }
          }
        }
        return c.json({ ok: true, id, status: "purged", files_deleted: filesDeleted });
      }
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status != 'trashed'", [id]);
      if (!row) return c.text(errText("page_not_found", 404).body, 404);

      const now = new Date().toISOString();
      await deps.storage.batch([
        {
          sql: "INSERT INTO memo_snapshots (id, memo_id, version, content, reason, actor, created_at) VALUES (?, ?, ?, ?, 'delete', ?, ?)",
          params: [crypto.randomUUID(), id, row.version, row.content, auth.agentId, now],
        },
        {
          sql: "UPDATE memos SET status = 'trashed', deleted_at = ?, last_actor = ?, updated_at = ? WHERE id = ?",
          params: [now, auth.agentId, now, id],
        },
      ]);
      return c.json({ ok: true, id, status: "trashed" });
    });

    app.post(`${prefix}/pages/:id/restore`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status = 'trashed'", [id]);
      if (!row) return c.text(errText("trashed_page_not_found", 404).body, 404);

      const now = new Date().toISOString();
      await deps.storage.execute(
        "UPDATE memos SET status = 'normal', deleted_at = NULL, last_actor = ?, updated_at = ? WHERE id = ?",
        [auth.agentId, now, id],
      );
      await syncWikilinkEdges(id, row.content);
      await syncInboundWikilinks(row.title, id).catch(() => 0);
      return c.json({ ok: true, id, status: "normal" });
    });

    // 8. Reindex (skip snapshot when unchanged)
    app.post(`${prefix}/pages/:id/reindex`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const id = c.req.param("id");
      const row = await deps.storage.first<MemoRow>("SELECT * FROM memos WHERE id = ? AND status = 'normal'", [id]);
      if (!row) return c.text(errText("page_not_found", 404).body, 404);

      const clean = stripFrontmatter(row.content);
      const nextTitle = extractTitle(clean);
      const nextL0 = extractSummaryL0(clean);
      const nextHeadings = JSON.stringify(extractHeadingsL1(clean));
      const nextTags = JSON.stringify(computeTags(row.tags_json, row.content, clean));

      if (nextTitle === row.title && nextL0 === row.summary_l0 && nextHeadings === row.headings_json && nextTags === row.tags_json) {
        return c.json({ ok: true, id, version: row.version, unchanged: 1 });
      }
      const nextVersion = row.version + 1;
      await deps.storage.execute(
        "UPDATE memos SET title = ?, summary_l0 = ?, headings_json = ?, tags_json = ?, version = ?, updated_at = ? WHERE id = ?",
        [nextTitle, nextL0, nextHeadings, nextTags, nextVersion, new Date().toISOString(), id],
      );
      if (deps.vector) {
        await deps.vector.upsert(id, `${nextTitle}\n${clean}`, { status: "normal" }).catch(() => {});
      }
      return c.json({ ok: true, id, version: nextVersion, unchanged: 0 });
    });

    // 9. Temporal Knowledge Graph
    app.post(`${prefix}/graph/sync`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const body = (await c.req.json().catch(() => null)) as {
        edges?: Array<{ src: string; rel: string; dst: string; cardinality?: "single" | "multi"; memo_id?: string; valid_from?: string; valid_until?: string }>;
      } | null;
      if (!body || !Array.isArray(body.edges)) return c.text(errText("invalid_graph_payload", 400).body, 400);
      // Validate the whole batch up front: a half-applied batch on a DB CHECK constraint
      // (cardinality) used to surface as a 500 after earlier edges were already inserted.
      const isId = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
      const validEdges = body.edges.every(
        (e) =>
          Boolean(e) &&
          isId(e.src) &&
          isId(e.rel) &&
          isId(e.dst) &&
          (e.cardinality === undefined || e.cardinality === "single" || e.cardinality === "multi"),
      );
      if (!validEdges) return c.text(errText("invalid_graph_payload", 400).body, 400);

      const now = new Date().toISOString();
      let inserted = 0;
      for (const e of body.edges) {
        const card = e.cardinality ?? "single";
        const newId = crypto.randomUUID();
        if (card === "single") {
          await deps.storage.execute(
            "UPDATE edges SET valid_until = ?, superseded_by = ? WHERE src_id = ? AND rel = ? AND valid_until IS NULL AND superseded_by IS NULL",
            [now, newId, e.src, e.rel],
          );
        }
        await deps.storage.execute(
          `INSERT INTO edges (id, src_id, rel, dst_id, cardinality, valid_from, valid_until, superseded_by, memo_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          [newId, e.src, e.rel, e.dst, card, e.valid_from ?? now, e.valid_until ?? null, e.memo_id ?? null, now],
        );
        inserted++;
      }
      return c.json({ ok: true, inserted });
    });

    app.get(`${prefix}/graph/:id`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const id = c.req.param("id");
      const asOf = c.req.query("as_of");
      const edges = asOf
        ? await deps.storage.query(
            `SELECT e.* FROM edges e LEFT JOIN memos m ON m.id = e.dst_id
             WHERE (e.src_id = ? OR e.dst_id = ?) AND (e.valid_from IS NULL OR e.valid_from <= ?) AND (e.valid_until IS NULL OR e.valid_until > ?)
               AND (m.id IS NULL OR m.status != 'trashed')`,
            [id, id, asOf, asOf],
          )
        : await deps.storage.query(
            `SELECT e.* FROM edges e LEFT JOIN memos m ON m.id = e.dst_id
             WHERE (e.src_id = ? OR e.dst_id = ?) AND e.valid_until IS NULL AND e.superseded_by IS NULL
               AND (m.id IS NULL OR m.status != 'trashed')`,
            [id, id],
          );
      // Remy's test report: an unknown id used to answer `200 {edges: []}`. Custom entity ids
      // created via POST /graph/sync keep their 200 as long as they carry edges; an id with no
      // edges and no live memo behind it (a stray UUID, a trashed note) is a page miss.
      if (edges.length === 0) {
        const memo = await deps.storage.first<{ id: string }>(
          "SELECT id FROM memos WHERE id = ? AND status != 'trashed'",
          [id],
        );
        if (!memo) return c.text(errText("page_not_found", 404).body, 404);
      }
      return c.json({ ok: true, id, edges });
    });

    // 10. Agent Stats (Tokenomics telemetry)
    app.get(`${prefix}/agent/stats`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const rows = await deps.storage.query(
        `SELECT agent_id, COUNT(*) AS calls, SUM(req_bytes) AS req_bytes, SUM(res_bytes) AS res_bytes
         FROM agent_api_stats GROUP BY agent_id ORDER BY calls DESC`,
      );
      return c.json({ ok: true, agents: rows });
    });

    // 11. Bulk Import (Markdown / Obsidian / Notion exports) with size & path guards
    app.post(`${prefix}/import`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const auth = c.get("auth");
      const contentLen = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(contentLen) && contentLen > 6_291_456) {
        return c.text("ERR|import_payload_too_large", 413);
      }
      const rawImport = await c.req.text();
      if (new TextEncoder().encode(rawImport).byteLength > 6_291_456) {
        return c.text("ERR|import_payload_too_large", 413);
      }
      let body: {
        files?: Array<{
          id?: string;
          path: string;
          content: string;
          tags?: string[];
          created_at?: string;
          updated_at?: string;
          last_actor?: string;
          comments?: Array<{ id?: string; content: string; author?: string; created_at?: string; updated_at?: string }>;
        }>;
        edges?: Array<{ src: string; rel: string; dst: string; cardinality?: "single" | "multi"; memo_id?: string; valid_from?: string; valid_until?: string }>;
      } | null = null;
      try {
        body = JSON.parse(rawImport);
      } catch {
        return c.text(errText("invalid_json", 400).body, 400);
      }
      if (!body || !Array.isArray(body.files)) return c.text(errText("invalid_import_payload", 400).body, 400);
      if (body.files.length > 200) return c.text(errText("import_too_many_files", 400).body, 400);
      // Steering #2: reject a malformed edge list before a single memo is written, so a bad
      // payload can never leave a half-imported batch behind.
      if (body.edges !== undefined) {
        if (!Array.isArray(body.edges)) return c.text(errText("invalid_graph_payload", 400).body, 400);
        for (const e of body.edges) {
          if (!e || typeof e !== "object" || Array.isArray(e)) {
            return c.text(errText("invalid_graph_payload", 400).body, 400);
          }
          if (typeof e.src !== "string" || !e.src.trim() || typeof e.rel !== "string" || !e.rel.trim() || typeof e.dst !== "string" || !e.dst.trim()) {
            return c.text(errText("invalid_graph_payload", 400).body, 400);
          }
          if (e.cardinality !== undefined && e.cardinality !== "single" && e.cardinality !== "multi") {
            return c.text(errText("invalid_graph_payload", 400).body, 400);
          }
        }
      }

      let imported = 0;
      let skipped = 0;
      let restored = 0;
      const wikilinkSources: Array<{ id: string; markdown: string }> = [];
      const vectorTargets: Array<{ id: string; title: string; body: string }> = [];
      const now = new Date().toISOString();
      let totalBytes = 0;
      const enc = new TextEncoder();
      const validated: Array<{
        id: string;
        clean: string;
        hash: string;
        tags: string[];
        createdAt: string;
        updatedAt: string;
        actor: string;
        comments: Array<{ id: string; content: string; author: string; created_at: string; updated_at: string }>;
      }> = [];
      for (const f of body.files) {
        if (!f || typeof f !== "object" || Array.isArray(f)) {
          return c.text(errText("invalid_import_file", 400).body, 400);
        }
        if (typeof f.path !== "string" || typeof f.content !== "string" || !f.path) {
          return c.text(errText("invalid_import_file", 400).body, 400);
        }
        // `_braidlog/` (manifest.json) is export metadata, not a note: re-importing our own
        // Obsidian ZIP must not turn the manifest into a memo.
        if (f.path.startsWith("_braidlog/")) {
          skipped++;
          continue;
        }
        const fileBytes = enc.encode(f.content).byteLength;
        totalBytes += fileBytes;
        if (
          /(^|[\\/])\.\.([\\/]|$)/.test(f.path) ||
          f.path.startsWith("/") ||
          f.path.startsWith("\\") ||
          /^[A-Za-z]:/.test(f.path) ||
          fileBytes > 512_000 ||
          totalBytes > 5_242_880
        ) {
          return c.text(errText("invalid_import_file", 400).body, 400);
        }
        const clean = stripFrontmatter(f.content);
        if (!clean) {
          skipped++;
          continue;
        }
        const preserveMeta = auth.role === "admin";
        if (Array.isArray(f.tags) && f.tags.length > 50) {
          return c.text(errText("import_too_many_tags", 400).body, 400);
        }
        if (Array.isArray(f.comments)) {
          if (f.comments.length > 100) return c.text(errText("import_too_many_comments", 400).body, 400);
          for (const cm of f.comments) {
            if (cm && typeof cm.content === "string" && enc.encode(cm.content).byteLength > 32_768) {
              return c.text(errText("import_comment_too_large", 400).body, 400);
            }
          }
        }
        const tags = [...new Set([
          ...(Array.isArray(f.tags) ? f.tags.filter((t) => typeof t === "string") : []),
          ...extractFrontmatterTags(f.content),
          ...extractTags(clean),
        ])];
        const comments = preserveMeta && Array.isArray(f.comments)
          ? f.comments
              .filter((cm) => cm && typeof cm.content === "string" && cm.content.trim())
              .map((cm) => ({
                id: typeof cm.id === "string" && cm.id ? cm.id : crypto.randomUUID(),
                content: cm.content,
                author: typeof cm.author === "string" && cm.author ? cm.author : auth.agentId,
                created_at: typeof cm.created_at === "string" && cm.created_at ? cm.created_at : now,
                updated_at: typeof cm.updated_at === "string" && cm.updated_at ? cm.updated_at : now,
              }))
          : [];
        validated.push({
          id: preserveMeta && typeof f.id === "string" && f.id ? f.id : crypto.randomUUID(),
          clean,
          hash: await sha256Hex(clean),
          tags,
          createdAt: preserveMeta && typeof f.created_at === "string" && f.created_at ? f.created_at : now,
          updatedAt: preserveMeta && typeof f.updated_at === "string" && f.updated_at ? f.updated_at : now,
          actor: preserveMeta && typeof f.last_actor === "string" && f.last_actor ? f.last_actor : auth.agentId,
          comments,
        });
      }
      for (const item of validated) {
        const exists = await deps.storage.first<{ id: string; status: string }>(
          "SELECT id, status FROM memos WHERE ingest_hash = ? OR id = ?",
          [item.hash, item.id],
        );
        if (exists) {
          if (exists.status === "trashed") {
            // M4: importing an identical note that sits in the trash restores it.
            await deps.storage.execute(
              "UPDATE memos SET status = 'normal', deleted_at = NULL, last_actor = ?, updated_at = ? WHERE id = ?",
              [item.actor, now, exists.id],
            );
            restored++;
            wikilinkSources.push({ id: exists.id, markdown: item.clean });
            vectorTargets.push({ id: exists.id, title: extractTitle(item.clean), body: item.clean });
          } else {
            skipped++;
          }
          continue;
        }
        try {
          await deps.storage.execute(
            `INSERT INTO memos (id, content, title, summary_l0, headings_json, tags_json, version, last_actor, status, ingest_hash, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'normal', ?, ?, ?)`,
            [
              item.id,
              item.clean,
              extractTitle(item.clean),
              extractSummaryL0(item.clean),
              JSON.stringify(extractHeadingsL1(item.clean)),
              JSON.stringify(item.tags),
              item.actor,
              item.hash,
              item.createdAt,
              item.updatedAt,
            ],
          );
        } catch {
          // K5: a UNIQUE/constraint race skips this file instead of failing the whole batch.
          skipped++;
          continue;
        }
        for (const cm of item.comments) {
          await deps.storage.execute(
            "INSERT OR IGNORE INTO comments (id, memo_id, content, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
            [cm.id, item.id, cm.content, cm.author, cm.created_at, cm.updated_at],
          );
        }
        imported++;
        wikilinkSources.push({ id: item.id, markdown: item.clean });
        vectorTargets.push({ id: item.id, title: extractTitle(item.clean), body: item.clean });
      }
      // M4: imported notes join the vector index like REST/MCP ingests do.
      if (deps.vector) {
        for (const target of vectorTargets) {
          await deps.vector.upsert(target.id, `${target.title}\n${target.body.slice(0, 2000)}`, { title: target.title }).catch(() => {});
        }
      }
      // P2-8 Wikilink auto-graph (second pass so links inside the same import resolve too).
      let wikilinksMatched = 0;
      for (const src of wikilinkSources) {
        const synced = await syncWikilinkEdges(src.id, src.markdown);
        wikilinksMatched += synced.added;
      }
      // Steering #1: notes that already said [[Title]] before this import get their inbound edge.
      for (const src of wikilinkSources) {
        await syncInboundWikilinks(extractTitle(src.markdown), src.id).catch(() => 0);
      }
      let edgesImported = 0;
      if (auth.role === "admin" && Array.isArray(body.edges)) {
        for (const e of body.edges) {
          if (!e?.src || !e?.rel || !e?.dst) continue;
          const dup = await deps.storage.first(
            "SELECT id FROM edges WHERE src_id = ? AND rel = ? AND dst_id = ? AND COALESCE(memo_id, '') = COALESCE(?, '') AND COALESCE(valid_from, '') = COALESCE(?, '') AND COALESCE(valid_until, '') = COALESCE(?, '')",
            [e.src, e.rel, e.dst, e.memo_id ?? null, e.valid_from ?? null, e.valid_until ?? null],
          );
          if (dup) continue;
          await deps.storage.execute(
            "INSERT INTO edges (id, src_id, rel, dst_id, cardinality, valid_from, valid_until, superseded_by, memo_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
            [crypto.randomUUID(), e.src, e.rel, e.dst, e.cardinality ?? "single", e.valid_from ?? now, e.valid_until ?? null, e.memo_id ?? null, now],
          );
          edgesImported++;
        }
      }
      return c.json({ ok: true, imported, skipped, restored, edges_imported: edgesImported, wikilink_edges: wikilinksMatched });
    });

    // 12. Obsidian ZIP Export
    app.get(`${prefix}/export/obsidian`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const rows = await deps.storage.query<MemoRow>(
        "SELECT * FROM memos WHERE status = 'normal' ORDER BY updated_at DESC, id ASC",
      );
      const enc = new TextEncoder();
      // The `.md` files stay plain Obsidian notes; `_braidlog/manifest.json` carries what a
      // Markdown file cannot (ids, versions, actors, comments, edges) so the ZIP is also a
      // complete round-trip backup. Import skips the `_braidlog/` folder on the way back.
      const commentRows = await deps.storage.query<{
        id: string;
        memo_id: string;
        content: string;
        author: string;
        created_at: string;
        updated_at: string;
      }>("SELECT id, memo_id, content, author, created_at, updated_at FROM comments ORDER BY created_at ASC");
      const edgeRows = await deps.storage.query<{
        id: string;
        src_id: string;
        rel: string;
        dst_id: string;
        cardinality: string;
        valid_from: string | null;
        valid_until: string | null;
        superseded_by: string | null;
        memo_id: string | null;
        created_at: string;
      }>(
        "SELECT id, src_id, rel, dst_id, cardinality, valid_from, valid_until, superseded_by, memo_id, created_at FROM edges ORDER BY created_at ASC",
      );
      const commentsByMemo = new Map<string, typeof commentRows>();
      for (const cm of commentRows) {
        const list = commentsByMemo.get(cm.memo_id);
        if (list) list.push(cm);
        else commentsByMemo.set(cm.memo_id, [cm]);
      }
      const edgesByMemo = new Map<string, Array<Record<string, unknown>>>();
      const addEdge = (memoId: string, direction: "out" | "in", e: (typeof edgeRows)[number]) => {
        const entry = {
          direction,
          id: e.id,
          src_id: e.src_id,
          rel: e.rel,
          dst_id: e.dst_id,
          cardinality: e.cardinality,
          valid_from: e.valid_from,
          valid_until: e.valid_until,
          superseded_by: e.superseded_by,
          memo_id: e.memo_id,
          created_at: e.created_at,
        };
        const list = edgesByMemo.get(memoId);
        if (list) list.push(entry);
        else edgesByMemo.set(memoId, [entry]);
      };
      for (const e of edgeRows) {
        addEdge(e.src_id, "out", e);
        if (e.dst_id !== e.src_id) addEdge(e.dst_id, "in", e);
      }
      const usedNames = new Map<string, number>();
      const files: Array<{ name: string; data: Uint8Array }> = [];
      const manifestNotes: Array<Record<string, unknown>> = [];
      for (const r of rows) {
        // `[[Title]]` resolves by file name in Obsidian, so the name must be the bare title.
        // Slice by code point (emoji-safe) and only number real title collisions.
        const base = [...r.title.replace(/[/\\:*?"<>|]/g, "_").replace(/[\r\n\t]+/g, " ")].slice(0, 40).join("").trim() || r.id;
        const dedupeKey = base.toLowerCase();
        const seen = (usedNames.get(dedupeKey) ?? 0) + 1;
        usedNames.set(dedupeKey, seen);
        const name = seen === 1 ? base : `${base} (${seen})`;
        // Frontmatter keeps tags alive across an Obsidian round trip (export -> import).
        let tags: string[] = [];
        try {
          const parsed = JSON.parse(r.tags_json || "[]") as unknown;
          if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
        } catch {
          tags = [];
        }
        const frontmatter = tags.length > 0 ? `---\ntags: [${tags.map((t) => JSON.stringify(t)).join(", ")}]\n---\n\n` : "";
        const fileName = `${name}.md`;
        files.push({ name: fileName, data: enc.encode(frontmatter + r.content) });
        manifestNotes.push({
          id: r.id,
          title: r.title,
          file: fileName,
          version: r.version,
          created_at: r.created_at,
          updated_at: r.updated_at,
          last_actor: r.last_actor,
          tags,
          comments: (commentsByMemo.get(r.id) ?? []).map((cm) => ({
            id: cm.id,
            author: cm.author,
            content: cm.content,
            created_at: cm.created_at,
            updated_at: cm.updated_at,
          })),
          edges: edgesByMemo.get(r.id) ?? [],
        });
      }
      const manifest = {
        format: "braidlog",
        version: 1,
        app_version: "2.0.0",
        exported_at: new Date().toISOString(),
        note_count: manifestNotes.length,
        notes: manifestNotes,
      };
      files.push({ name: "_braidlog/manifest.json", data: enc.encode(`${JSON.stringify(manifest, null, 2)}\n`) });
      const zip = buildStoreZip(files);
      return new Response(zip, {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": 'attachment; filename="braidlog-obsidian.zip"',
        },
      });
    });

    // 13. Insights (Grok XAI_API_KEY first, fallback AI / deterministic summary)
    app.post(`${prefix}/app/insights`, async (c) => {
      const authErr = await authenticate(c, true);
      if (authErr) return authErr;
      const body = (await c.req.json().catch(() => null)) as { content?: string; prompt?: string } | null;
      const content = body?.content?.trim() ?? "";
      if (!content) return c.text(errText("empty_content", 400).body, 400);

      if (deps.ai) {
        const result = await deps.ai.summarize(content, body?.prompt);
        return c.json({ ok: true, ...result });
      }
      return c.json({
        ok: true,
        model: "deterministic-l0",
        summary: `### Summary\n\n${extractSummaryL0(content, 240)}`,
      });
    });

    // 14. MCP JSON-RPC 2.0
    app.post(`${prefix}/mcp`, async (c) => {
      const authErr = await authenticate(c, false);
      if (authErr) return authErr;
      const mcpLen = Number(c.req.header("content-length") ?? "0");
      if (Number.isFinite(mcpLen) && mcpLen > 1_048_576) {
        return c.text("ERR|mcp_payload_too_large", 413);
      }
      const rawMcp = await c.req.text();
      if (new TextEncoder().encode(rawMcp).byteLength > 1_048_576) {
        return c.text("ERR|mcp_payload_too_large", 413);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawMcp);
      } catch {
        // K4: an unparseable body is a JSON-RPC Parse error (-32700), distinct from Invalid Request.
        return c.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
      }
      const rpc = parsed as { id?: unknown; method?: unknown; params?: unknown };
      const rawId = rpc.id;
      if (rawId !== undefined && rawId !== null && typeof rawId !== "string" && typeof rawId !== "number") {
        return c.json(
          { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be a string, number or null" } },
          400,
        );
      }
      const rpcId: string | number | null = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;
      if (typeof rpc.method !== "string" || rpc.method.trim() === "") {
        return c.json(
          { jsonrpc: "2.0", id: rpcId, error: { code: -32600, message: "Invalid Request: method must be a non-empty string" } },
          400,
        );
      }
      const method = rpc.method;
      // A request with no id, or a notifications/* method, is a notification: 202 with no body.
      if (rawId === undefined || method.startsWith("notifications/")) {
        return c.body(null, 202);
      }
      const rpcError = (code: number, message: string, status: 400 | 403 | 404, errCode?: string) =>
        c.json({ jsonrpc: "2.0", id: rpcId, error: { code, message, ...(errCode ? { data: `ERR|${errCode}` } : {}) } }, status);

      if (method === "initialize") {
        return c.json({
          jsonrpc: "2.0",
          id: rpcId,
          result: { protocolVersion: "2025-03-26", serverInfo: { name: "braidlog", version: "2.0.0" }, capabilities: { tools: {} } },
        });
      }
      if (method === "tools/list") {
        return c.json({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            tools: [
              { name: "query_notes", description: "Search notes with L0 summaries", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
              { name: "read_note", description: "Read note by ID", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
              { name: "ingest_note", description: "Create note", inputSchema: { type: "object", properties: { content: { type: "string" } }, required: ["content"] } },
            ],
          },
        });
      }
      if (method === "tools/call") {
        const params = (rpc.params && typeof rpc.params === "object" && !Array.isArray(rpc.params) ? rpc.params : {}) as Record<string, unknown>;
        const name = String(params.name ?? "");
        const rawArgs = params.arguments;
        const args = (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}) as Record<string, unknown>;
        if (name === "query_notes") {
          const q = String(args.q ?? "");
          const rows = await deps.storage.query(
            "SELECT id, title, summary_l0 FROM memos WHERE status = 'normal' AND instr(lower(content), lower(?)) > 0 LIMIT 10",
            [q],
          );
          return c.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify(rows) }] } });
        }
        if (name === "read_note") {
          const row = await deps.storage.first("SELECT id, title, content, version FROM memos WHERE id = ? AND status = 'normal'", [String(args.id ?? "")]);
          if (!row) return rpcError(-32004, "Note not found", 404);
          return c.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify(row) }] } });
        }
        if (name === "ingest_note") {
          const auth = c.get("auth");
          if (deps.readOnlyDemo) return rpcError(-32003, "Read-only demo: writes are disabled", 403, "demo_read_only");
          if (auth.role === "read") return rpcError(-32003, "Read-only token cannot create notes", 403, "forbidden_read_only_token");
          const content = stripFrontmatter(String(args.content ?? ""));
          if (!content) return rpcError(-32602, "Empty content", 400, "empty_content");
          const hash = await sha256Hex(content);
          const existing = await deps.storage.first<{ id: string; version: number; status: string }>(
            "SELECT id, version, status FROM memos WHERE ingest_hash = ?",
            [hash],
          );
          if (existing) {
            const text = async (body: Record<string, unknown>) =>
              c.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
            if (existing.status === "trashed") {
              // M2: dedup must restore a trashed note exactly like REST POST /ingest.
              await deps.storage.execute(
                "UPDATE memos SET status = 'normal', deleted_at = NULL, last_actor = ?, updated_at = ? WHERE id = ?",
                [auth.agentId, new Date().toISOString(), existing.id],
              );
              await syncWikilinkEdges(existing.id, content).catch(() => ({ added: 0, removed: 0 }));
              await syncInboundWikilinks(extractTitle(content), existing.id).catch(() => 0);
              return text({ ok: true, id: existing.id, version: existing.version, dedup: 1, restored: 1 });
            }
            await syncWikilinkEdges(existing.id, content).catch(() => ({ added: 0, removed: 0 }));
            return text({ ok: true, id: existing.id, version: existing.version, dedup: 1 });
          }
          const id = crypto.randomUUID();
          const now = new Date().toISOString();
          const title = extractTitle(content);
          try {
            await deps.storage.execute(
              "INSERT INTO memos (id, content, title, summary_l0, headings_json, tags_json, version, last_actor, status, ingest_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, 'normal', ?, ?, ?)",
              [id, content, title, extractSummaryL0(content), JSON.stringify(extractHeadingsL1(content)), JSON.stringify(extractTags(content)), auth.agentId, hash, now, now],
            );
          } catch {
            const race = await deps.storage.first<{ id: string; version: number }>("SELECT id, version FROM memos WHERE ingest_hash = ?", [hash]);
            if (race) {
              return c.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, id: race.id, version: race.version, dedup: 1 }) }] } });
            }
            return rpcError(-32603, "Could not create the note", 400, "ingest_failed");
          }
          // M2: a new MCP note gets the same vector + wikilink work as a REST ingest.
          if (deps.vector) {
            await deps.vector.upsert(id, `${title}\n${extractSummaryL0(content)}\n${content.slice(0, 2000)}`, { title }).catch(() => {});
          }
          await syncWikilinkEdges(id, content).catch(() => ({ added: 0, removed: 0 }));
          await syncInboundWikilinks(title, id).catch(() => 0);
          return c.json({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify({ ok: true, id, version: 1, dedup: 0, actor: auth.agentId }) }] } });
        }
        return rpcError(-32602, `Unknown tool: ${name}`, 400);
      }
      return rpcError(-32601, "Method not found", 404);
    });
  }

  registerApiRoutes("/api/v1");
  registerApiRoutes("/api");

  // Compact agent discovery file (llms.txt convention), zero personal data.
  app.get("/llms.txt", (c) => {
    const body = [
      "# Braidlog — Human + AI Agents Hub",
      "> Where human insight and AI agents' memories braid into one living log. Shared SQLite/D1 workspace with byte-level tokenomics.",
      "",
      "- Agent guide: GET /api/v1/agent/guide",
      "- OpenAPI 3.1: GET /api/v1/openapi.json",
      "- MCP JSON-RPC 2.0: POST /api/v1/mcp",
      "- Cheap search: GET /api/v1/query?q=<keyword>&limit=5 (L0 summaries)",
      "- Compact wire format: GET /api/v1/query?q=<keyword>&format=toon (also works for list mode without q)",
      "- Layered read: GET /api/v1/pages/<id>?view=summary|outline|full (ETag/304)",
      "- Incremental diff: GET /api/v1/pages/<id>?since_version=<N> (changed_blocks only)",
      "- Keyset paging: GET /api/v1/query?cursor=<updated_at>|<id> (list mode, returns next_cursor)",
      "- Wikilink graph: [[Title]] mentions auto-sync `wikilink` edges (read GET /api/v1/graph/<id>)",
      "- Ingest: POST /api/v1/ingest (Bearer write token; identity is token-derived)",
      "- Attachments: POST /api/v1/files (multipart `file`), GET /api/v1/files/<key>",
      "- Telemetry: GET /api/v1/agent/stats",
      "- Who am I: GET /api/v1/auth/me (agent_id, role)",
      "- Tokens (admin): GET/POST /api/v1/tokens, PATCH/DELETE /api/v1/tokens/<id>; `bl_` token shown once",
      "- Trash: GET /api/v1/trash · restore POST /api/v1/pages/<id>/restore · purge DELETE /api/v1/pages/<id>?hard=true",
      "- History: GET /api/v1/pages/<id>/history (snapshots, newest first)",
      "- Comments: GET/POST /api/v1/pages/<id>/comments",
      "- Health: GET /api/v1/health",
      "- Skill: skills/braidlog/SKILL.md + scripts/sn.mjs",
      "",
      "Identity comes from the Bearer token only. Errors follow `ERR|<code>`. No credentials in this file.",
    ].join("\n");
    return c.text(`${body}\n`, 200, { "Content-Type": "text/plain; charset=utf-8" });
  });

  app.get("/api/v1/openapi.json", (c) => {
    const doc = app.getOpenAPIDocument({
      openapi: "3.1.0",
      info: {
        title: "Braidlog — Human + AI Agents Collaboration Hub",
        version: "2.0.0",
        description: "Braidlog braids human insight and multiple AI agents' memories into one living log: a shared workspace with byte-level tokenomics and SQLite portability.",
      },
    });
    doc.paths = {
      ...doc.paths,
      "/api/v1/query": {
        get: {
          summary: "Search notes (FTS5 -> Vector -> AI synonym, cached + daily cap) or list notes; ?format=toon compact wire format, ?cursor= keyset paging",
          parameters: [
            { name: "q", in: "query", required: false, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 50 } },
            { name: "offset", in: "query", required: false, schema: { type: "integer", minimum: 0 } },
            {
              name: "cursor",
              in: "query",
              required: false,
              description: "`<updated_at>|<id>` keyset cursor for list mode; returns `next_cursor` while more rows remain",
              schema: { type: "string" },
            },
            {
              name: "format",
              in: "query",
              required: false,
              description: "`toon` returns `OK|mode=...|total=...|limit=...|offset=...` + `id|title|summary_l0` lines for search and list mode",
              schema: { type: "string", enum: ["json", "toon"] },
            },
          ],
          responses: { "200": { description: "Query results" } },
        },
      },
      "/api/v1/pages/{id}": {
        get: {
          summary: "Read note (ETag/304, view=summary|outline|full, ?since_version=<N> incremental block diff)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "view", in: "query", required: false, schema: { type: "string", enum: ["summary", "outline", "full"] } },
            {
              name: "since_version",
              in: "query",
              required: false,
              description: "Positive integer. Returns `{ mode: \"diff\", changed_blocks, removed_block_ids, unchanged_count }`; falls back to full with `diff_fallback: \"snapshot_not_found\"` when no snapshot exists",
              schema: { type: "integer", minimum: 1 },
            },
          ],
          responses: { "200": { description: "Page detail" }, "404": { description: "Not found" } },
        },
        put: {
          summary: "Full markdown replace with optimistic locking (`expected_version`) and wikilink graph auto-sync",
          responses: { "200": { description: "Updated" }, "409": { description: "Version conflict" } },
        },
        delete: { summary: "Soft delete or admin hard delete (?hard=true; purges unreferenced attachments)", responses: { "200": { description: "Deleted" } } },
      },
      "/api/v1/pages/{id}/blocks": { patch: { summary: "Optimistic-locked block patch (auto-syncs [[wikilink]] edges)", responses: { "200": { description: "Updated" }, "409": { description: "Version conflict" } } } },
      "/api/v1/pages/{id}/restore": { post: { summary: "Restore soft-deleted note", responses: { "200": { description: "Restored" } } } },
      "/api/v1/pages/{id}/history": {
        get: {
          summary: "Version history: memo_snapshots newest first, plus the current version summary (read+; 404 if the note is missing or trashed)",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } },
          ],
          responses: { "200": { description: "Snapshots" }, "404": { description: "Not found" } },
        },
      },
      "/api/v1/pages/{id}/comments": {
        get: { summary: "List comments (read+; 404 if the note is missing or trashed)", responses: { "200": { description: "Comments" }, "404": { description: "Not found" } } },
        post: {
          summary: "Add a comment (write+; author is the token's agent id; 403 in a read-only demo)",
          responses: { "201": { description: "Created" }, "400": { description: "Empty or oversized comment" }, "403": { description: "Read-only token or demo" }, "404": { description: "Not found" } },
        },
      },
      "/api/v1/trash": { get: { summary: "List trashed notes (authenticated read+ only, never public in the demo)", responses: { "200": { description: "Trashed notes" }, "401": { description: "Unauthorized" } } } },
      "/api/v1/auth/me": { get: { summary: "Current token identity (agent_id, role)", responses: { "200": { description: "Identity" }, "401": { description: "Unauthorized" } } } },
      "/api/v1/tokens": {
        get: { summary: "List agent tokens (admin only; never returns hashes)", responses: { "200": { description: "Tokens" }, "403": { description: "Admin required / read-only demo" } } },
        post: {
          summary: "Issue a token `{ agent_id, role }` → `201 { token }` — plaintext shown once, only the SHA-256 hash is stored",
          responses: { "201": { description: "Created" }, "400": { description: "Invalid agent_id or role" }, "403": { description: "Admin required / read-only demo" }, "409": { description: "Agent already has a token" } },
        },
      },
      "/api/v1/tokens/{id}": {
        patch: { summary: "Change a token's role (admin only; the last admin cannot be demoted)", responses: { "200": { description: "Updated" }, "403": { description: "Admin required" }, "404": { description: "Not found" }, "409": { description: "Last admin protected" } } },
        delete: { summary: "Revoke a token (admin only; the last admin cannot be revoked)", responses: { "200": { description: "Revoked" }, "403": { description: "Admin required" }, "404": { description: "Not found" }, "409": { description: "Last admin protected" } } },
      },
      "/api/v1/pages/{id}/reindex": { post: { summary: "Recompute hash/outline/vector index", responses: { "200": { description: "Reindexed" } } } },
      "/api/v1/ingest": { post: { summary: "Create note from Markdown or TOON (auto-syncs [[wikilink]] edges; body capped at 1 MiB -> 413)", responses: { "201": { description: "Created" }, "413": { description: "Payload too large" } } } },
      "/api/v1/files": {
        post: {
          summary: "Upload attachment (multipart field `file`, max 10 MB) — write token required",
          responses: { "201": { description: "Created" }, "403": { description: "Read-only token or read-only demo" }, "501": { description: "Blob storage not configured" } },
        },
      },
      "/api/v1/files/{key}": {
        get: {
          summary: "Serve attachment bytes (immutable cache; safe inline types)",
          responses: { "200": { description: "File bytes" }, "404": { description: "Not found" } },
        },
        delete: {
          summary: "Delete an attachment (admin only; 403 otherwise)",
          responses: { "200": { description: "Deleted" }, "403": { description: "Admin role required" }, "404": { description: "Not found" } },
        },
      },
      "/api/v1/import": { post: { summary: "Bulk import Markdown/Obsidian notes, temporal edges & [[wikilink]] auto-edges", responses: { "200": { description: "Imported" } } } },
      "/api/v1/export/obsidian": { get: { summary: "Export all active notes as Obsidian ZIP", responses: { "200": { description: "ZIP archive" } } } },
      "/api/v1/graph/{id}": { get: { summary: "Read temporal knowledge graph edges (?as_of=)", responses: { "200": { description: "Graph edges" } } } },
      "/api/v1/agent/stats": { get: { summary: "Per-agent byte telemetry", responses: { "200": { description: "Stats" } } } },
      "/api/v1/app/insights": { post: { summary: "Generate AI insight via Grok / Workers AI", responses: { "200": { description: "Insight" } } } },
      "/api/v1/mcp": { post: { summary: "MCP JSON-RPC 2.0 endpoint", responses: { "200": { description: "JSON-RPC response" } } } },
    };
    return c.json(doc);
  });

  // Unknown `/api*` route or unsupported method: keep the `ERR|<code>` wire format instead of
  // Hono's plain "404 Not Found" (Remy's test report). Non-API paths fall through to the default
  // 404 so the SPA fallback in worker.ts / node.ts still decides what the browser sees.
  app.notFound((c) => {
    if (c.req.path === "/api" || c.req.path.startsWith("/api/")) {
      return c.text("ERR|not_found", 404);
    }
    return c.text("404 Not Found", 404);
  });

  return app;
}
