/**
 * The session's note cache: note bodies and their discussion, kept in memory so a tap paints in
 * the same frame instead of after a round trip to a D1 database in the US.
 *
 * Rules this module enforces, unchanged from when it lived inside `App`:
 * - one shared request per note (an in-flight read is reused, never doubled);
 * - a cached body is re-verified with `If-None-Match` and costs a 304 when nobody touched it;
 * - at most two warm requests in flight, so prefetching never starves the open it serves;
 * - a different credential is a different reader: every cache is dropped when the token changes.
 */

import { useEffect, useRef } from "react";
import type { CommentRow, CommentsFetch, DetailFetch, MemoDetail, MemoSummary } from "../types";

export interface NoteCache {
  readDetail: (id: string) => Promise<DetailFetch>;
  readComments: (id: string) => Promise<CommentsFetch>;
  /** Warm one note (and its comments) without touching the screen — the tap opens at 0ms. */
  prefetchDetail: (id: string) => void;
  prefetchComments: (id: string) => void;
  rememberComments: (id: string, rows: CommentRow[]) => void;
  /** Prefetch the notes at the top of a freshly loaded list, staggered. */
  warmTopNotes: (list: MemoSummary[]) => void;
  detailOf: (id: string) => MemoDetail | undefined;
  setDetail: (id: string, next: MemoDetail) => void;
  /** Patch a cached body in place — a no-op when that note was never cached. */
  patchDetail: (id: string, patch: (prev: MemoDetail) => MemoDetail) => void;
  commentsOf: (id: string) => CommentRow[] | undefined;
  /** Age in ms of the cached discussion, for the "still fresh enough" test. */
  commentsAge: (id: string) => number;
  forgetDetail: (id: string) => void;
  forgetComments: (id: string) => void;
}

export function useNoteCache(token: string): NoteCache {
  const authHeaders = () => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
  });

  // Instant opening: what we already know about each note's body, kept for the session. Opening a
  // cached note paints it in the same frame and only *verifies* it against D1 in the background.
  const detailCacheRef = useRef<Map<string, MemoDetail>>(new Map());
  const detailInflightRef = useRef<Map<string, Promise<DetailFetch>>>(new Map());
  // Discussion is cached exactly like the bodies: warmed on prefetch, painted *with* the note
  // instead of a beat later, and revalidated behind an already-drawn list (no pop-in).
  const commentsCacheRef = useRef<Map<string, CommentRow[]>>(new Map());
  const commentsAtRef = useRef<Map<string, number>>(new Map());
  const commentsInflightRef = useRef<Map<string, Promise<CommentsFetch>>>(new Map());
  const warmTimersRef = useRef<number[]>([]);

  // --- Note bodies: one memory cache, one shared request per note ---------------------------------
  // The staging D1 lives in the US, so `/api/v1/pages/:id` costs a few hundred ms on a Korean
  // phone. That round trip is unavoidable — so it happens *before* the tap (prefetch) or behind an
  // already-painted pane (revalidation), never as a blank "loading" screen in front of the reader.
  const readDetail = (id: string): Promise<DetailFetch> => {
    const inflight = detailInflightRef.current.get(id);
    if (inflight) return inflight;
    const cached = detailCacheRef.current.get(id);
    const headers: Record<string, string> = { ...authHeaders() };
    // The server's ETag is `"v<version>-<updated_at>"`, which the cached copy can rebuild exactly.
    // A note nobody touched then costs a 304 instead of its whole body.
    if (cached) headers["If-None-Match"] = `"v${cached.version}-${cached.updated_at}"`;
    const request = (async (): Promise<DetailFetch> => {
      try {
        const res = await fetch(`/api/v1/pages/${encodeURIComponent(id)}`, { headers });
        if (res.status === 304) return { detail: cached ?? null, status: "unchanged" };
        if (res.status === 404) {
          detailCacheRef.current.delete(id);
          return { detail: null, status: "notfound" };
        }
        if (!res.ok) return { detail: null, status: "error" };
        const loaded = (await res.json()) as MemoDetail;
        detailCacheRef.current.set(id, loaded);
        return { detail: loaded, status: "ok" };
      } catch {
        return { detail: null, status: "error" };
      } finally {
        detailInflightRef.current.delete(id);
      }
    })();
    detailInflightRef.current.set(id, request);
    return request;
  };

  // --- Comments: one cache, one shared request per note (the body's rules apply) ----------------
  const readComments = (id: string): Promise<CommentsFetch> => {
    const inflight = commentsInflightRef.current.get(id);
    if (inflight) return inflight;
    const request = (async (): Promise<CommentsFetch> => {
      try {
        const res = await fetch(`/api/v1/pages/${encodeURIComponent(id)}/comments`, { headers: authHeaders() });
        if (!res.ok) return { rows: null, status: "error" };
        const data = (await res.json()) as { items?: CommentRow[] };
        const rows = data.items ?? [];
        commentsCacheRef.current.set(id, rows);
        commentsAtRef.current.set(id, Date.now());
        return { rows, status: "ok" };
      } catch {
        return { rows: null, status: "error" };
      } finally {
        commentsInflightRef.current.delete(id);
      }
    })();
    commentsInflightRef.current.set(id, request);
    return request;
  };

  /** Warm one note's discussion too — the note and its comments then open in the same frame. */
  const prefetchComments = (id: string) => {
    if (!token) return;
    if (commentsCacheRef.current.has(id)) return;
    if (commentsInflightRef.current.size >= 2) return;
    void readComments(id);
  };

  /** Keep the cache honest after a write, so the next open does not fetch what we just made. */
  const rememberComments = (id: string, rows: CommentRow[]) => {
    commentsCacheRef.current.set(id, rows);
    commentsAtRef.current.set(id, Date.now());
  };

  /** Warm one note's body (and its comments) without touching the screen — the tap opens at 0ms. */
  const prefetchDetail = (id: string) => {
    if (!token) return;
    prefetchComments(id);
    if (detailCacheRef.current.has(id)) return;
    // Two warm requests at a time at most: prefetching must never starve the open it serves.
    if (detailInflightRef.current.size >= 2) return;
    void readDetail(id);
  };

  /**
   * Prefetch the notes at the top of a freshly loaded list, staggered so the first paint and the
   * readable list keep the bandwidth they need.
   */
  const warmTopNotes = (list: MemoSummary[]) => {
    for (const timer of warmTimersRef.current) window.clearTimeout(timer);
    warmTimersRef.current = list.slice(0, 5).map((row, i) =>
      window.setTimeout(() => prefetchDetail(row.id), 140 + i * 160),
    );
  };

  const detailOf = (id: string) => detailCacheRef.current.get(id);
  const setDetail = (id: string, next: MemoDetail) => {
    detailCacheRef.current.set(id, next);
  };
  const patchDetail = (id: string, patch: (prev: MemoDetail) => MemoDetail) => {
    const prev = detailCacheRef.current.get(id);
    if (prev) detailCacheRef.current.set(id, patch(prev));
  };
  const commentsOf = (id: string) => commentsCacheRef.current.get(id);
  const commentsAge = (id: string) => commentsAtRef.current.get(id) ?? 0;
  const forgetDetail = (id: string) => {
    detailCacheRef.current.delete(id);
  };
  const forgetComments = (id: string) => {
    commentsCacheRef.current.delete(id);
    commentsAtRef.current.delete(id);
  };

  // A different credential is a different reader: nothing cached under the old one may be shown
  // to the next person who signs in on this tab.
  useEffect(() => {
    detailCacheRef.current.clear();
    detailInflightRef.current.clear();
    commentsCacheRef.current.clear();
    commentsAtRef.current.clear();
    commentsInflightRef.current.clear();
  }, [token]);

  // Sweep the prefetch timers when the app unmounts (they only warm a cache; nothing to flush).
  useEffect(() => {
    const timers = warmTimersRef.current;
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, []);

  return {
    readDetail,
    readComments,
    prefetchDetail,
    prefetchComments,
    rememberComments,
    warmTopNotes,
    detailOf,
    setDetail,
    patchDetail,
    commentsOf,
    commentsAge,
    forgetDetail,
    forgetComments,
  };
}
