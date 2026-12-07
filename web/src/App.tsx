import {
  Activity,
  Archive,
  ArrowLeft,
  BarChart3,
  Bold,
  Check,
  Clock,
  ChevronDown,
  ChevronRight,
  Download,
  Copy,
  Eye,
  Folder,
  FolderOpen,
  Globe,
  Hash,
  History,
  ImagePlus,
  KeyRound,
  LayoutGrid,
  List,
  ListChecks,
  ListOrdered,
  Maximize2,
  Menu,
  MessageSquare,
  Minimize2,
  Palette,
  Pencil,
  Pin,
  RotateCcw,
  Search,
  Send,
  Share2,
  Sparkles,
  Trash2,
  Upload,
  UserPlus,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent as ReactClipboardEvent, DragEvent as ReactDragEvent, ReactNode } from "react";
import { createTranslator, LOCALE_OPTIONS, type Locale } from "./i18n";
import { insertText, localStamp, prefixLines, toggleHeading, wrapSelection, type EditorKind } from "./lib/editor";
import { compressImage, formatBytes } from "./lib/image-compress";
import { lineDiff } from "./lib/diff";
import { MarkdownView } from "./lib/markdown";

const THEMES = [
  { id: "default", ko: "기본 (Default)", en: "Default" },
  { id: "midnight-indigo", ko: "미드나잇 인디고", en: "Midnight Indigo" },
  { id: "forest-sage", ko: "포레스트 세이지", en: "Forest Sage" },
  { id: "warm-sepia", ko: "웜 세피아", en: "Warm Sepia" },
  { id: "nordic-snow", ko: "노르딕 스노우", en: "Nordic Snow" },
  { id: "rose-quartz", ko: "로즈 쿼츠", en: "Rose Quartz" },
  { id: "aurora-nordic", ko: "오로라 노르딕", en: "Aurora Nordic" },
] as const;

interface MemoSummary {
  id: string;
  title: string;
  summary_l0: string;
  tags_json: string;
  version: number;
  last_actor: string;
  updated_at: string;
  folder: string;
  pinned: number;
  status: string;
}

interface MemoDetail {
  id: string;
  title: string;
  content_md: string;
  version: number;
  last_actor: string;
  updated_at: string;
  folder: string;
  pinned: boolean;
  status: string;
}

interface FolderRow {
  folder: string;
  count: number;
  archived: number;
}

interface ActivityRow {
  id: string;
  actor: string;
  action: string;
  memo_id: string;
  title: string;
  version: number | null;
  created_at: string;
  snippet?: string;
}

type ViewScope = "all" | "pinned" | "archived" | "activity";

type Role = "read" | "write" | "admin";

interface TokenRow {
  id: string;
  agent_id: string;
  role: Role;
  created_at: string;
  expires_at: string | null;
  expired?: boolean;
}

interface TrashRow {
  id: string;
  title: string;
  summary_l0: string;
  updated_at: string;
  last_actor: string;
  deleted_at: string | null;
}

interface HistoryRow {
  id: string;
  version: number;
  content: string | null;
  reason: string;
  actor: string;
  created_at: string;
  redacted?: boolean;
}

interface CommentRow {
  id: string;
  content: string;
  author: string;
  created_at: string;
}

/**
 * Magic invite link: `/#invite=<token>`. Read before React mounts so the secret never
 * stays in the address bar (the hash is history-visible and can end up in a shared link).
 */
function readInviteToken(): string | null {
  const m = window.location.hash.match(/^#invite=([A-Za-z0-9._~-]{8,256})$/);
  return m ? m[1] : null;
}

/** The onboarding prompt an owner can paste into any agent (Claude Code, Cursor, Muse, ...). */
function agentOnboardingPrompt(origin: string, token: string): string {
  return [
    "You are joining a Braidlog workspace as an AI agent.",
    "",
    `Server: ${origin}`,
    `Token: ${token}`,
    "Skill (read this first): skills/braidlog/SKILL.md in the Braidlog project (or ask the owner for it).",
    "",
    "Quick check:",
    `  curl -s "${origin}/api/v1/auth/me" -H "Authorization: Bearer ${token}"`,
    `  curl -s "${origin}/api/v1/query?limit=5" -H "Authorization: Bearer ${token}"`,
    "",
    "Rules:",
    "- Read cheap first: L0 search (GET /api/v1/query), then ?view=outline, then the full note.",
    "- Identity comes from the Bearer token only; never spoof X-Agent-Id.",
    "- Every edit sends expected_version; on ERR|version_conflict re-read, merge and retry.",
    "- Use POST /api/v1/pages/<id>/comments for discussion instead of editing the note body.",
    "- Errors look like ERR|<code>; stop and report rather than guessing.",
  ].join("\n");
}

function tagsOf(item: MemoSummary): string[] {
  try {
    const parsed = JSON.parse(item.tags_json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function headingsOf(md: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of md.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (m) out.push(m[1].trim());
  }
  return out;
}

function formatStamp(iso: string, locale: Locale): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const now = Date.now();
  const diffMs = now - d.getTime();
  const locTag = locale === "ko" ? "ko-KR" : locale === "ja" ? "ja-JP" : locale === "zh" ? "zh-CN" : locale === "es" ? "es-ES" : "en-US";
  const rtf = new Intl.RelativeTimeFormat(locTag, { numeric: "auto" });
  const diffHours = Math.round(diffMs / 3_600_000);
  if (diffHours < 1) return rtf.format(0, "day");
  if (diffHours < 24) return rtf.format(-diffHours, "hour");
  const diffDays = Math.round(diffMs / 86_400_000);
  if (diffDays < 30) return rtf.format(-diffDays, "day");
  return d.toLocaleDateString(locTag, { month: "short", day: "numeric" });
}

export function App() {
  const [locale, setLocale] = useState<Locale>(() => (localStorage.getItem("sn2.locale") as Locale) || "ko");
  const t = createTranslator(locale);

  const [theme, setTheme] = useState<string>(() => localStorage.getItem("sn2.theme") || "midnight-indigo");
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [accountSub, setAccountSub] = useState<"none" | "lang" | "theme" | "token">("none");

  const [token, setToken] = useState<string>(() => localStorage.getItem("sn2.token") || "");
  const [viewMode, setViewMode] = useState<"list" | "gallery">(
    () => (localStorage.getItem("sn2.view") as "list" | "gallery") || "list",
  );

  const [items, setItems] = useState<MemoSummary[]>([]);
  const [allItems, setAllItems] = useState<MemoSummary[]>([]);
  const [workspaceTotal, setWorkspaceTotal] = useState<number | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<"auth" | "error" | null>(null);
  const [totalNotes, setTotalNotes] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [searchText, setSearchText] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  // #12: tags come from the whole workspace, not from the one page of notes the list has loaded.
  const [globalTags, setGlobalTags] = useState<Array<{ tag: string; count: number }>>([]);
  // Organisation: folder tree, pinned/archived/activity views, actor filter.
  const [scope, setScope] = useState<ViewScope>("all");
  const [folders, setFolders] = useState<FolderRow[]>([]);
  const [folderPaths, setFolderPaths] = useState<string[]>([]);
  const [folderFilter, setFolderFilter] = useState<string | null>(null);
  const [collapsedFolders, setCollapsedFolders] = useState<string[]>([]);
  const [actorFilter, setActorFilter] = useState<string | null>(null);
  const [activityRows, setActivityRows] = useState<ActivityRow[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);
  const [activityError, setActivityError] = useState(false);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);
  const [historyDiff, setHistoryDiff] = useState(false);
  const [inviteExpiry, setInviteExpiry] = useState<number>(0);
  const [keepOriginal, setKeepOriginal] = useState(false);
  const [composerFolder, setComposerFolder] = useState("");
  const [composerTab, setComposerTab] = useState<"write" | "preview">("write");
  const [editFolder, setEditFolder] = useState("");
  // The folder as it was when editing started, so a reload knows whether the user typed their own
  // value (keep it) or never touched it (adopt whatever the newest version says).
  const [editFolderBase, setEditFolderBase] = useState("");
  const [editorTab, setEditorTab] = useState<"write" | "preview">("write");
  const [uploading, setUploading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<MemoDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<"notfound" | "error" | null>(null);
  const [draft, setDraft] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return [p.get("title"), p.get("text"), p.get("url")].filter(Boolean).join("\n");
  });
  const [submitting, setSubmitting] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [blobEnabled, setBlobEnabled] = useState(false);

  // Mobile drawer swipe state (zero flash on close)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const swipeRef = useRef<{ x: number; y: number; active: boolean | null }>({ x: 0, y: 0, active: null });
  const detailReqRef = useRef(0);
  // #16: which note the pane is actually showing. An async answer (history, reload-latest) that
  // comes back after the user moved to another note is discarded instead of repainting that note.
  const openNoteIdRef = useRef<string | null>(null);

  // Outline resizer on desktop
  const [outlineWidth, setOutlineWidth] = useState<number>(() => Number(localStorage.getItem("sn2.outlineW")) || 240);
  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // AI Insight, Wikilink preview, Delete confirm, Stats & Import modals
  const [insightMd, setInsightMd] = useState("");
  const [insightLoading, setInsightLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  // R1/#14: what the user had typed when a 409 arrived, kept next to the version that won.
  const [editConflict, setEditConflict] = useState<{
    draft: string;
    latest: string;
    folderMine: string;
    folderTheirs: string;
  } | null>(null);
  const [wikiPreview, setWikiPreview] = useState<{ title: string; summary: string } | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsRows, setStatsRows] = useState<Array<{ agent_id: string; calls: number; res_bytes: number }>>([]);
  const [importOpen, setImportOpen] = useState(false);

  // Collaboration & admin surfaces: who am I, invites, trash, history, comments.
  const [myRole, setMyRole] = useState<Role | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteKind, setInviteKind] = useState<"human" | "agent">("human");
  const [inviteName, setInviteName] = useState("");
  const [inviteRole, setInviteRole] = useState<Role>("write");
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteMsg, setInviteMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [inviteOutput, setInviteOutput] = useState("");
  const [inviteShare, setInviteShare] = useState<{ url: string; text: string } | null>(null);
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [tokensLoading, setTokensLoading] = useState(false);
  const [tokensError, setTokensError] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashRows, setTrashRows] = useState<TrashRow[]>([]);
  const [trashBusy, setTrashBusy] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyRows, setHistoryRows] = useState<HistoryRow[]>([]);
  const [historyCurrent, setHistoryCurrent] = useState<number | null>(null);
  const [historyPick, setHistoryPick] = useState<string | null>(null);
  const [historyBusy, setHistoryBusy] = useState(false);
  const [comments, setComments] = useState<CommentRow[]>([]);
  const [commentsLoading, setCommentsLoading] = useState(false);
  const [commentsError, setCommentsError] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [toast, setToast] = useState("");

  // Markdown toolbar (composer + inline editor): cursors, uploads and fullscreen.
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const toolbarFileRef = useRef<HTMLInputElement>(null);
  const [toolbarTarget, setToolbarTarget] = useState<EditorKind>("draft");
  const [composerFull, setComposerFull] = useState(false);
  const [editorFull, setEditorFull] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("sn2.theme", theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale;
    localStorage.setItem("sn2.locale", locale);
  }, [locale]);

  const showToast = (message: string) => {
    setToast(message);
    window.setTimeout(() => setToast(""), 4000);
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDeleteOpen(false);
      setWikiPreview(null);
      setImportOpen(false);
      setStatsOpen(false);
      setThemeMenuOpen(false);
      setInviteOpen(false);
      setTrashOpen(false);
      setHistoryOpen(false);
      setComposerFull(false);
      setEditorFull(false);
      setLightbox(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const authHeaders = () => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
  });

  const loadList = async (
    q = search,
    opts?: { scope?: ViewScope; folder?: string | null; actor?: string | null; tag?: string | null },
  ) => {
    const wantedScope = opts?.scope ?? scope;
    const wantedFolder = opts?.folder !== undefined ? opts.folder : folderFilter;
    const wantedActor = opts?.actor !== undefined ? opts.actor : actorFilter;
    if (wantedScope === "activity") {
      await loadActivity();
      return;
    }
    setListLoading(true);
    try {
      const params = new URLSearchParams({ limit: "40" });
      if (q.trim()) params.set("q", q.trim());
      if (wantedScope === "archived") params.set("status", "archived");
      if (wantedFolder !== null) params.set("folder", wantedFolder);
      if (wantedActor) params.set("actor", wantedActor);
      // #12: the tag filter is a server-side scope, so it reaches notes past the first page.
      const wantedTag = opts?.tag !== undefined ? opts.tag : tagFilter;
      if (wantedTag) params.set("tag", wantedTag);
      const res = await fetch(`/api/v1/query?${params.toString()}`, { headers: authHeaders() });
      if (res.status === 401 && demoMode && token !== "demo-public-readonly") {
        // A stale token in storage must not hide the public demo notes.
        setToken("demo-public-readonly");
        localStorage.setItem("sn2.token", "demo-public-readonly");
        return;
      }
      if (res.status === 401) {
        // Distinguish "no/expired token" from "no notes yet" so the user is not sent
        // hunting for an empty workspace they cannot see.
        setListError("auth");
        return;
      }
      if (!res.ok) {
        setListError("error");
        return;
      }
      const data = await res.json();
      const list = (data.items ?? []) as MemoSummary[];
      const tot = Number(data.total ?? list.length);
      setItems(list);
      setTotalNotes(tot);
      // Keyset cursor from `/api/v1/query` (list mode): a workspace bigger than one page
      // keeps the rest one press away instead of silently ending at 40 notes.
      setNextCursor((data.next_cursor as string | null | undefined) ?? null);
      setListError(null);
      if (!q.trim()) {
        setAllItems(list);
        setWorkspaceTotal(tot);
      }
      // Fresh folder counts and tag counts keep the sidebar in step with edits made elsewhere.
      void loadFolders();
      void loadTags();
    } catch {
      setListError("error");
    } finally {
      setListLoading(false);
    }
  };

  const loadActivity = async () => {
    setActivityLoading(true);
    setActivityError(false);
    try {
      const res = await fetch("/api/v1/activity?limit=80", { headers: authHeaders() });
      if (!res.ok) {
        setActivityError(true);
        return;
      }
      const data = await res.json();
      setActivityRows((data.items ?? []) as ActivityRow[]);
    } catch {
      // #17: a failure is a state of its own — not the same as "no activity yet".
      setActivityError(true);
    } finally {
      setActivityLoading(false);
    }
  };

  const loadFolders = async () => {
    try {
      const res = await fetch("/api/v1/folders", { headers: authHeaders() });
      if (!res.ok) return;
      const data = await res.json();
      setFolders((data.items ?? []) as FolderRow[]);
      setFolderPaths((data.paths ?? []) as string[]);
    } catch {
      // navigation chrome only
    }
  };

  const loadTags = async () => {
    try {
      const res = await fetch("/api/v1/tags", { headers: authHeaders() });
      if (!res.ok) return;
      const data = await res.json();
      setGlobalTags(((data.items ?? []) as Array<{ tag: string; count: number }>).filter((row) => row && typeof row.tag === "string"));
    } catch {
      // the tag list is navigation chrome; the local counts still render
    }
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: "40", cursor: nextCursor });
      // Search results page with their own `off|<n>` cursor: keep `q` so page 2 is the same query.
      if (search.trim()) params.set("q", search.trim());
      if (scope === "archived") params.set("status", "archived");
      if (folderFilter !== null) params.set("folder", folderFilter);
      if (actorFilter) params.set("actor", actorFilter);
      if (tagFilter) params.set("tag", tagFilter);
      const res = await fetch(`/api/v1/query?${params.toString()}`, {
        headers: authHeaders(),
      });
      if (!res.ok) {
        setListError("error");
        return;
      }
      const data = await res.json();
      const page = (data.items ?? []) as MemoSummary[];
      // Compute the merge outside the state updater: calling `setAllItems` inside it made React
      // run a second state update during render (N5).
      const seen = new Set(items.map((i) => i.id));
      const merged = [...items, ...page.filter((i) => !seen.has(i.id))];
      setItems(merged);
      if (!search.trim()) setAllItems(merged);
      setTotalNotes(Number(data.total ?? totalNotes));
      setNextCursor((data.next_cursor as string | null | undefined) ?? null);
      setListError(null);
    } catch {
      setListError("error");
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    // `#invite=<token>` must leave the address bar as soon as we know whether this
    // instance is writable: the hash is shared with screenshots, history and pasted links.
    const invite = readInviteToken();
    const clearInviteHash = () =>
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    fetch("/api/v1/health")
      .then((r) => (r.ok ? r.json() : null))
      .then((h: { read_only_demo?: boolean; blob_enabled?: boolean } | null) => {
        if (!h) return;
        setDemoMode(Boolean(h.read_only_demo));
        setBlobEnabled(Boolean(h.blob_enabled));
        if (h.read_only_demo) {
          // The read-only demo exposes exactly one public read token; use it
          // even when an older token is still sitting in localStorage.
          setToken("demo-public-readonly");
          localStorage.setItem("sn2.token", "demo-public-readonly");
          if (invite) {
            clearInviteHash();
            showToast(t("invite.inviteDemoIgnored"));
          }
          return;
        }
        if (invite) {
          localStorage.setItem("sn2.token", invite);
          clearInviteHash();
          showToast(t("invite.inviteApplied"));
          // Same token as before still needs a workspace reload; a new one refetches via the [token] effect.
          if (invite === token) void loadList("");
          else setToken(invite);
        }
      })
      .catch(() => {});
    // Runs once: the hash is consumed here, and the locale of this first paint is fine for toast text.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The current token's role decides whether admin-only controls (manage access, purge) show.
  useEffect(() => {
    if (!token) {
      setMyRole(null);
      return;
    }
    let alive = true;
    fetch("/api/v1/auth/me", { headers: authHeaders() })
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { role?: Role } | null) => {
        if (alive) setMyRole(me?.role ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  // Comments follow the open note (by id, so a version reload does not refetch needlessly).
  const detailId = detail?.id ?? null;
  const loadComments = async (memoId: string) => {
    setCommentsLoading(true);
    setCommentsError(false);
    try {
      const res = await fetch(`/api/v1/pages/${encodeURIComponent(memoId)}/comments`, { headers: authHeaders() });
      if (!res.ok) {
        setCommentsError(true);
        return;
      }
      const data = (await res.json()) as { items?: CommentRow[] };
      setComments(data.items ?? []);
    } catch {
      setCommentsError(true);
    } finally {
      setCommentsLoading(false);
    }
  };
  useEffect(() => {
    if (!detailId) {
      setComments([]);
      setCommentDraft("");
      setCommentsError(false);
      setCommentsLoading(false);
      return;
    }
    let alive = true;
    setCommentsLoading(true);
    setCommentsError(false);
    fetch(`/api/v1/pages/${encodeURIComponent(detailId)}/comments`, { headers: authHeaders() })
      .then((r) => {
        if (!r.ok) throw new Error("comments_failed");
        return r.json();
      })
      .then((d: { items?: CommentRow[] } | null) => {
        if (alive) setComments(d?.items ?? []);
      })
      .catch(() => {
        if (alive) setCommentsError(true);
      })
      .finally(() => {
        if (alive) setCommentsLoading(false);
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailId, token]);

  useEffect(() => {
    if (!token) {
      // No credential: stop the skeleton instead of spinning forever.
      setListLoading(false);
      return;
    }
    void loadList("");
    void loadFolders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  useEffect(() => {
    if (!searchOpen) return;
    const trimmed = searchText.trim();
    if (trimmed === search) return;
    const timer = window.setTimeout(() => {
      setSearch(trimmed);
      setTagFilter(null);
      void loadList(trimmed);
    }, 300);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText, searchOpen]);

  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    if (selectedId) {
      el.scrollTop = 0;
      return;
    }
    const saved = Number(sessionStorage.getItem("sn2.scrollTop") || 0);
    if (saved <= 0) return;

    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    el.addEventListener("wheel", cancel, { passive: true, once: true });
    el.addEventListener("touchstart", cancel, { passive: true, once: true });

    const restore = () => {
      if (!cancelled && mainRef.current) mainRef.current.scrollTop = saved;
    };
    const raf = requestAnimationFrame(restore);
    const t1 = window.setTimeout(restore, 50);
    const t2 = window.setTimeout(restore, 140);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      el.removeEventListener("wheel", cancel);
      el.removeEventListener("touchstart", cancel);
    };
  }, [selectedId, items.length]);

  useEffect(() => {
    const onPopState = async () => {
      const m = window.location.pathname.match(/^\/memo\/([^/]+)$/);
      if (m) {
        const id = decodeURIComponent(m[1]);
        openNoteIdRef.current = id;
        setSelectedId(id);
        setDetailLoading(true);
        try {
          const res = await fetch(`/api/v1/pages/${id}`, { headers: authHeaders() });
          if (res.ok) {
            setDetail(await res.json());
            setDetailError(null);
          } else {
            setDetail(null);
            setDetailError(res.status === 404 ? "notfound" : "error");
          }
        } catch {
          setDetail(null);
          setDetailError("error");
        } finally {
          setDetailLoading(false);
        }
      } else {
        openNoteIdRef.current = null;
        setSelectedId(null);
        setDetail(null);
        setDetailError(null);
      }
    };
    window.addEventListener("popstate", onPopState);
    if (token) void onPopState();
    return () => window.removeEventListener("popstate", onPopState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const openDetail = async (id: string) => {
    if (mainRef.current && !selectedId) {
      sessionStorage.setItem("sn2.scrollTop", String(Math.round(mainRef.current.scrollTop)));
    }
    if (window.location.pathname !== `/memo/${encodeURIComponent(id)}`) {
      window.history.pushState({ memoId: id }, "", `/memo/${encodeURIComponent(id)}`);
    }
    const reqId = ++detailReqRef.current;
    openNoteIdRef.current = id;
    setSelectedId(id);
    setEditing(false);
    setEditConflict(null);
    setEditFolderBase("");
    setInsightMd("");
    setDetailError(null);
    setDetailLoading(true);
    try {
      const res = await fetch(`/api/v1/pages/${id}`, { headers: authHeaders() });
      if (detailReqRef.current !== reqId) return;
      if (res.ok) {
        setDetail(await res.json());
        setDetailError(null);
      } else {
        // A failed detail fetch must never leave a blank pane behind.
        setDetail(null);
        setDetailError(res.status === 404 ? "notfound" : "error");
      }
    } catch {
      if (detailReqRef.current === reqId) {
        setDetail(null);
        setDetailError("error");
      }
    } finally {
      if (detailReqRef.current === reqId) setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    detailReqRef.current++;
    openNoteIdRef.current = null;
    setEditorFull(false);
    if (window.history.state?.memoId) {
      window.history.back();
    } else {
      window.history.replaceState(null, "", "/");
      setSelectedId(null);
      setDetail(null);
      setEditing(false);
    }
  };

  const handleSaveEdit = async () => {
    if (!detail || !editDraft.trim() || demoMode) return;
    setEditSaving(true);
    setEditError(null);
    try {
      const res = await fetch(`/api/v1/pages/${detail.id}`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ expected_version: detail.version, content_md: editDraft, folder: editFolder }),
      });
      if (res.ok) {
        setEditing(false);
        await openDetail(detail.id);
        await loadList(search);
      } else if (res.status === 409) {
        // Optimistic lock lost: someone edited (or moved) this note first. Keep the draft and say so.
        setEditError(t("note.editConflict"));
      } else if (res.status === 400) {
        // A body that is only frontmatter is refused as empty — say that instead of "try again".
        const code = (await res.text()).trim();
        setEditError(code === "ERR|empty_content" ? t("note.editEmpty") : t("note.editFailed"));
      } else {
        setEditError(t("note.editFailed"));
      }
    } catch {
      setEditError(t("note.editFailed"));
    } finally {
      setEditSaving(false);
    }
  };

  const reloadLatestEdit = async () => {
    if (!detail) return;
    // #16: this response belongs to the note that was open when the reload started. If the user
    // switches to another note meanwhile, a late answer must not replace that note's editor.
    const targetId = detail.id;
    try {
      const res = await fetch(`/api/v1/pages/${targetId}`, { headers: authHeaders() });
      // M3: only clear the conflict state when the reload actually succeeded — otherwise the
      // user would keep the stale draft with no warning and silently overwrite the newer note.
      if (!res.ok) return;
      const fresh = (await res.json()) as MemoDetail;
      if (openNoteIdRef.current !== targetId) return;
      // R1/#14: keep what the user typed instead of replacing it, and show the two side by side.
      const myDraft = editDraft;
      const myFolder = editFolder;
      // #15: only adopt the newest folder when the user never typed their own — otherwise their
      // intentional move would be silently undone by someone else's older change.
      const folderUntouched = myFolder.trim() === editFolderBase.trim();
      setDetail(fresh);
      setEditDraft(fresh.content_md ?? "");
      if (folderUntouched) {
        setEditFolder(fresh.folder ?? "");
        setEditFolderBase(fresh.folder ?? "");
      }
      setEditError(null);
      setEditing(true);
      if (myDraft.trim() && myDraft !== (fresh.content_md ?? "")) {
        setEditConflict({
          draft: myDraft,
          latest: fresh.content_md ?? "",
          folderMine: myFolder,
          folderTheirs: fresh.folder ?? "",
        });
      }
    } catch {
      // Network failure: leave the banner and the draft untouched.
    }
  };

  const applySearch = (q: string) => {
    setSearch(q);
    setTagFilter(null);
    void loadList(q, { tag: null });
  };

  const clearSearch = () => {
    setSearch("");
    setSearchText("");
    setTagFilter(null);
    void loadList("", { tag: null });
  };

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false);
      if (searchText || search) clearSearch();
      return;
    }
    setSearchOpen(true);
    setSearchText(search);
    window.setTimeout(() => searchRef.current?.focus(), 30);
  };

  const toggleTag = (tag: string) => {
    const next = tagFilter === tag ? null : tag;
    setTagFilter(next);
    // The filter is re-run on the server, so it applies to every matching note, not just this page.
    void loadList(search, { tag: next });
  };

  // --- Organisation views: every switch reloads the list with its own scope -------------
  const applyScope = (next: ViewScope) => {
    setScope(next);
    setTagFilter(null);
    if (next === "activity") {
      void loadActivity();
      return;
    }
    void loadList(search, { scope: next, tag: null });
  };

  const selectFolder = (folder: string | null) => {
    setFolderFilter(folder);
    setScope("all");
    setTagFilter(null);
    void loadList(search, { scope: "all", folder, tag: null });
  };

  const selectActor = (actor: string | null) => {
    setActorFilter(actor);
    void loadList(search, { actor });
  };

  const toggleFolderCollapse = (path: string) => {
    setCollapsedFolders((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]));
  };

  const setMemoFlag = async (field: "pinned" | "status") => {
    if (!detail || demoMode) return;
    const action =
      field === "pinned"
        ? detail.pinned
          ? "unpin"
          : "pin"
        : detail.status === "archived"
          ? "unarchive"
          : "archive";
    const res = await fetch(`/api/v1/pages/${detail.id}/${action}`, { method: "POST", headers: authHeaders() });
    if (!res.ok) {
      showToast(t("error.actionFailed"));
      return;
    }
    await openDetail(detail.id);
    await loadList(search);
  };

  // --- Checklist toggle from the rendered note (indexes task items in reading order) ---
  const toggleTaskAt = async (taskIndex: number) => {
    if (!detail || demoMode) return;
    const lines = detail.content_md.split("\n");
    let seen = -1;
    let target = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(lines[i])) {
        seen++;
        if (seen === taskIndex) {
          target = i;
          break;
        }
      }
    }
    if (target < 0) return;
    lines[target] = lines[target].replace(/^(\s*[-*+]\s+\[)([ xX])(\])/, (_m, a: string, b: string, c: string) =>
      `${a}${b.trim() ? " " : "x"}${c}`,
    );
    const res = await fetch(`/api/v1/pages/${detail.id}`, {
      method: "PUT",
      headers: authHeaders(),
      body: JSON.stringify({ expected_version: detail.version, content_md: lines.join("\n") }),
    });
    if (res.ok) {
      await openDetail(detail.id);
      await loadList(search);
    } else if (res.status === 409) {
      showToast(t("note.editConflict"));
    } else {
      showToast(t("error.actionFailed"));
    }
  };

  // --- Image paste / drop with client-side WebP compression -----------------------------
  const uploadImageFile = async (kind: EditorKind, file: File): Promise<boolean> => {
    if (demoMode) {
      showToast(t("attach.disabledDemo"));
      return false;
    }
    if (!blobEnabled) {
      showToast(t("attach.disabledNoBlob"));
      return false;
    }
    setUploading(true);
    try {
      const result = await compressImage(file, { keepOriginal });
      const upload = new File([result.blob], result.name || file.name, { type: result.type || file.type });
      const form = new FormData();
      form.set("file", upload);
      const res = await fetch("/api/v1/files", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      });
      if (!res.ok) throw new Error(await res.text());
      const uploaded = (await res.json()) as { url: string; content_type: string };
      const safeName = (result.name || file.name).replace(/[[\]]/g, "");
      const markdown = /^image\//.test(uploaded.content_type)
        ? `![${safeName}](${uploaded.url})`
        : `[${safeName}](${uploaded.url})`;
      const value = editorValue(kind);
      const el = editorEl(kind);
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      applyEditorResult(kind, insertText(value, start, end, markdown));
      if (result.compressed) {
        showToast(
          `${t("img.compressed")} · ${formatBytes(result.originalBytes)} → ${formatBytes(result.bytes)} WebP`,
        );
      } else {
        showToast(t("attach.done"));
      }
      return true;
    } catch {
      showToast(t("attach.failed"));
      return false;
    } finally {
      setUploading(false);
    }
  };

  const handleEditorPaste = async (kind: EditorKind, event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) await uploadImageFile(kind, file);
  };

  const handleEditorDrop = async (kind: EditorKind, event: ReactDragEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) {
      if (file.type.startsWith("image/")) await uploadImageFile(kind, file);
    }
  };

  const handleCreate = async () => {
    if (submitting || !draft.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/ingest", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ content: draft, ...(composerFolder.trim() ? { folder: composerFolder.trim() } : {}) }),
      });
      if (res.ok) {
        setDraft("");
        await loadList(search);
      } else {
        // A silent failure left the draft looking saved-but-lost; say what happened (M9).
        showToast(t("error.createFailed"));
      }
    } catch {
      showToast(t("error.createFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async () => {
    if (!detail) return;
    try {
      const res = await fetch(`/api/v1/pages/${detail.id}`, { method: "DELETE", headers: authHeaders() });
      if (res.ok) {
        setDeleteOpen(false);
        closeDetail();
        await loadList(search);
      } else {
        showToast(t("error.deleteFailed"));
      }
    } catch {
      showToast(t("error.deleteFailed"));
    }
  };

  const handleInsight = async () => {
    if (!detail || insightLoading) return;
    setInsightLoading(true);
    try {
      const res = await fetch("/api/v1/app/insights", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ content: detail.content_md }),
      });
      if (res.ok) {
        const j = await res.json();
        setInsightMd(j.summary || "");
      } else {
        showToast(t("error.insightFailed"));
      }
    } catch {
      showToast(t("error.insightFailed"));
    } finally {
      setInsightLoading(false);
    }
  };

  const handleWikiClick = async (title: string) => {
    const res = await fetch(`/api/v1/query?q=${encodeURIComponent(title)}&limit=1`, { headers: authHeaders() });
    if (!res.ok) return;
    const j = await res.json();
    const hit = j.items?.[0];
    setWikiPreview({
      title,
      summary: hit ? hit.summary_l0 : "No matching note yet.",
    });
  };

  const handleImportFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files: Array<{ path: string; content: string }> = [];
    for (const f of Array.from(fileList)) {
      if (f.name.endsWith(".md") || f.name.endsWith(".txt")) {
        files.push({ path: f.name, content: await f.text() });
      }
    }
    const res = await fetch("/api/v1/import", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ files }),
    });
    if (res.ok) {
      setImportOpen(false);
      await loadList(search);
    }
  };

  const exportObsidian = async () => {
    const res = await fetch("/api/v1/export/obsidian", {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "braidlog-obsidian.zip";
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const openStats = async () => {
    const r = await fetch("/api/v1/agent/stats", { headers: authHeaders() });
    if (r.ok) setStatsRows((await r.json()).agents ?? []);
    setStatsOpen(true);
  };

  // --- Copy helper: clipboard API first, hidden textarea fallback for older webviews ---
  const copyText = async (text: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        return ok;
      } catch {
        return false;
      }
    }
  };

  // --- Invite / access management ---
  const loadTokens = async () => {
    setTokensLoading(true);
    setTokensError(false);
    try {
      const r = await fetch("/api/v1/tokens", { headers: authHeaders() });
      if (!r.ok) {
        setTokensError(true);
        return;
      }
      setTokens(((await r.json()).items ?? []) as TokenRow[]);
    } catch {
      // #17: "could not load" must look different from "there are no tokens".
      setTokensError(true);
    } finally {
      setTokensLoading(false);
    }
  };

  const openInvite = () => {
    setInviteOpen(true);
    setInviteMsg(null);
    setInviteOutput("");
    setInviteShare(null);
    if (myRole === "admin") void loadTokens();
  };

  const createInvite = async () => {
    if (inviteBusy) return;
    if (demoMode) {
      setInviteMsg({ kind: "err", text: t("invite.demoDisabled") });
      return;
    }
    const name = inviteName.trim();
    if (!name) {
      setInviteMsg({ kind: "err", text: t("invite.nameLabel") });
      return;
    }
    setInviteBusy(true);
    setInviteMsg(null);
    setInviteOutput("");
    setInviteShare(null);
    try {
      const res = await fetch("/api/v1/tokens", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ agent_id: name, role: inviteRole, expires_in_days: inviteExpiry }),
      });
      if (!res.ok) {
        const code = (await res.text()).trim();
        const text =
          code === "ERR|agent_exists"
            ? t("invite.agentExists")
            : code === "ERR|last_admin_protected"
              ? t("invite.lastAdmin")
              : t("invite.createFailed");
        setInviteMsg({ kind: "err", text });
        return;
      }
      const data = (await res.json()) as { token: string };
      const origin = window.location.origin;
      if (inviteKind === "human") {
        const link = `${origin}/#invite=${data.token}`;
        setInviteOutput(link);
        setInviteShare({ url: link, text: `${t("invite.title")} · Braidlog` });
        const ok = await copyText(link);
        // The token exists either way; if the clipboard is blocked, point at the box below
        // instead of reporting a failed creation the user would retry into `agent_exists`.
        setInviteMsg({ kind: "ok", text: ok ? t("invite.humanLinkCopied") : t("invite.copyManual") });
      } else {
        const prompt = agentOnboardingPrompt(origin, data.token);
        setInviteOutput(prompt);
        setInviteShare(null);
        const ok = await copyText(prompt);
        setInviteMsg({ kind: "ok", text: ok ? t("invite.agentPromptCopied") : t("invite.copyManual") });
      }
      setInviteName("");
      if (myRole === "admin") await loadTokens();
    } catch {
      setInviteMsg({ kind: "err", text: t("invite.createFailed") });
    } finally {
      setInviteBusy(false);
    }
  };

  const shareInvite = async () => {
    if (!inviteShare || !navigator.share) return;
    try {
      await navigator.share({ title: "Braidlog", text: inviteShare.text, url: inviteShare.url });
    } catch {
      // the user dismissed the share sheet
    }
  };

  const changeTokenRole = async (id: string, role: Role) => {
    try {
      const res = await fetch(`/api/v1/tokens/${id}`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ role }),
      });
      if (res.ok) {
        setTokens((prev) => prev.map((tk) => (tk.id === id ? { ...tk, role } : tk)));
        return;
      }
      const code = (await res.text()).trim();
      showToast(code === "ERR|last_admin_protected" ? t("invite.lastAdmin") : t("error.actionFailed"));
      await loadTokens();
    } catch {
      showToast(t("error.actionFailed"));
    }
  };

  const revokeToken = async (row: TokenRow) => {
    if (!window.confirm(t("invite.revokeConfirm"))) return;
    try {
      const res = await fetch(`/api/v1/tokens/${row.id}`, { method: "DELETE", headers: authHeaders() });
      if (res.ok) {
        setTokens((prev) => prev.filter((tk) => tk.id !== row.id));
        return;
      }
      const code = (await res.text()).trim();
      showToast(code === "ERR|last_admin_protected" ? t("invite.lastAdmin") : t("error.actionFailed"));
    } catch {
      showToast(t("error.actionFailed"));
    }
  };

  // --- Trash ---
  const openTrash = async () => {
    setTrashOpen(true);
    setTrashBusy(true);
    setTrashRows([]);
    try {
      const r = await fetch("/api/v1/trash", { headers: authHeaders() });
      if (r.ok) setTrashRows(((await r.json()).items ?? []) as TrashRow[]);
      else showToast(t("error.actionFailed"));
    } catch {
      showToast(t("error.actionFailed"));
    } finally {
      setTrashBusy(false);
    }
  };

  const restoreTrashed = async (id: string) => {
    setTrashBusy(true);
    try {
      const res = await fetch(`/api/v1/pages/${id}/restore`, { method: "POST", headers: authHeaders() });
      if (res.ok) {
        setTrashRows((prev) => prev.filter((row) => row.id !== id));
        showToast(t("trash.restored"));
        await loadList(search);
      } else {
        showToast(t("error.actionFailed"));
      }
    } finally {
      setTrashBusy(false);
    }
  };

  const purgeTrashed = async (id: string) => {
    if (!window.confirm(t("trash.purgeConfirm"))) return;
    setTrashBusy(true);
    try {
      const res = await fetch(`/api/v1/pages/${id}?hard=true`, { method: "DELETE", headers: authHeaders() });
      if (res.ok) {
        setTrashRows((prev) => prev.filter((row) => row.id !== id));
        await loadList(search);
      } else {
        showToast(t("error.actionFailed"));
      }
    } finally {
      setTrashBusy(false);
    }
  };

  // --- Version history ---
  const openHistory = async () => {
    if (!detail) return;
    // #16: note A's history must never land in note B's dialog.
    const targetId = detail.id;
    setHistoryOpen(true);
    setHistoryBusy(true);
    setHistoryRows([]);
    setHistoryPick(null);
    setHistoryCurrent(detail.version);
    try {
      const res = await fetch(`/api/v1/pages/${encodeURIComponent(targetId)}/history`, { headers: authHeaders() });
      if (openNoteIdRef.current !== targetId) return;
      if (res.ok) {
        const data = await res.json();
        setHistoryRows((data.items ?? []) as HistoryRow[]);
        setHistoryCurrent(Number(data.current?.version ?? detail.version));
      } else {
        showToast(t("error.actionFailed"));
      }
    } catch {
      if (openNoteIdRef.current === targetId) showToast(t("error.actionFailed"));
    } finally {
      setHistoryBusy(false);
    }
  };

  const restoreVersion = async () => {
    if (!detail || !historyPick || demoMode) return;
    const snap = historyRows.find((row) => row.id === historyPick);
    if (!snap || snap.content == null) return;
    if (!window.confirm(t("history.restoreConfirm"))) return;
    setHistoryBusy(true);
    try {
      const res = await fetch(`/api/v1/pages/${detail.id}`, {
        method: "PUT",
        headers: authHeaders(),
        body: JSON.stringify({ expected_version: detail.version, content_md: snap.content }),
      });
      if (res.ok) {
        setHistoryOpen(false);
        showToast(t("history.restored"));
        await openDetail(detail.id);
        await loadList(search);
      } else if (res.status === 409) {
        showToast(t("note.editConflict"));
        await openHistory();
      } else {
        showToast(t("error.actionFailed"));
      }
    } finally {
      setHistoryBusy(false);
    }
  };

  // --- Comments ---
  const postComment = async () => {
    if (!detail || demoMode || commentBusy || !commentDraft.trim()) return;
    setCommentBusy(true);
    try {
      const res = await fetch(`/api/v1/pages/${detail.id}/comments`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ content: commentDraft.trim() }),
      });
      if (res.ok) {
        const data = (await res.json()) as { comment: CommentRow };
        setComments((prev) => [...prev, data.comment]);
        setCommentDraft("");
      } else {
        showToast(t("error.actionFailed"));
      }
    } finally {
      setCommentBusy(false);
    }
  };

  const roleLabel = (role: Role) =>
    role === "read" ? t("role.read") : role === "write" ? t("role.write") : t("role.admin");

  // --- Markdown toolbar (composer + inline editor) ---
  const editorValue = (kind: EditorKind) => (kind === "draft" ? draft : editDraft);
  const setEditorValue = (kind: EditorKind, next: string) => {
    if (kind === "draft") setDraft(next);
    else setEditDraft(next);
  };
  const editorEl = (kind: EditorKind) => (kind === "draft" ? draftRef.current : editRef.current);

  const applyEditorResult = (kind: EditorKind, result: { text: string; selStart: number; selEnd: number }) => {
    setEditorValue(kind, result.text);
    const el = editorEl(kind);
    if (!el) return;
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(result.selStart, result.selEnd);
    });
  };

  const runToolbarAction = (kind: EditorKind, action: "heading" | "bold" | "bullet" | "numbered" | "check" | "stamp") => {
    const el = editorEl(kind);
    const value = editorValue(kind);
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const result =
      action === "heading"
        ? toggleHeading(value, start, end)
        : action === "bold"
          ? wrapSelection(value, start, end, "**", "**", t("editor.bold"))
          : action === "bullet"
            ? prefixLines(value, start, end, () => "- ")
            : action === "numbered"
              ? prefixLines(value, start, end, (i) => `${i + 1}. `)
              : action === "check"
                ? prefixLines(value, start, end, () => "- [ ] ")
                : insertText(value, start, end, localStamp());
    applyEditorResult(kind, result);
  };

  const pickEditorFile = (kind: EditorKind) => {
    if (demoMode) {
      showToast(t("attach.disabledDemo"));
      return;
    }
    if (!blobEnabled) {
      showToast(t("attach.disabledNoBlob"));
      return;
    }
    setToolbarTarget(kind);
    toolbarFileRef.current?.click();
  };

  const handleEditorFile = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (toolbarFileRef.current) toolbarFileRef.current.value = "";
    if (!file) return;
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await fetch("/api/v1/files", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      });
      if (!res.ok) throw new Error(await res.text());
      const uploaded = (await res.json()) as { url: string; content_type: string };
      const safeName = file.name.replace(/[[\]]/g, "");
      const markdown = /^image\//.test(uploaded.content_type)
        ? `![${safeName}](${uploaded.url})`
        : `[${safeName}](${uploaded.url})`;
      const kind = toolbarTarget;
      const value = editorValue(kind);
      const el = editorEl(kind);
      const start = el?.selectionStart ?? value.length;
      const end = el?.selectionEnd ?? value.length;
      applyEditorResult(kind, insertText(value, start, end, markdown));
      showToast(t("attach.done"));
    } catch {
      showToast(t("attach.failed"));
    }
  };

  const renderEditorToolbar = (kind: EditorKind, full: boolean, onToggleFull: () => void) => {
    const fileBlocked = demoMode || !blobEnabled;
    const fileTitle = demoMode ? t("attach.disabledDemo") : !blobEnabled ? t("attach.disabledNoBlob") : t("editor.file");
    const btn =
      "stitch-btn h-8 w-8 min-w-0 justify-center p-0 hover:bg-[var(--surface-2)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";
    return (
      <div
        role="toolbar"
        aria-label={t("editor.toolbar")}
        className="flex min-w-0 flex-1 flex-nowrap items-center gap-0.5"
      >
        <button
          type="button"
          title={t("editor.heading")}
          aria-label={t("editor.heading")}
          onClick={() => runToolbarAction(kind, "heading")}
          className={btn}
        >
          <Hash className="size-3.5" />
        </button>
        <button
          type="button"
          title={fileTitle}
          aria-label={t("editor.file")}
          disabled={fileBlocked}
          onClick={() => pickEditorFile(kind)}
          className={btn}
        >
          <ImagePlus className="size-3.5" />
        </button>
        <button
          type="button"
          title={t("editor.bold")}
          aria-label={t("editor.bold")}
          onClick={() => runToolbarAction(kind, "bold")}
          className={btn}
        >
          <Bold className="size-3.5" />
        </button>
        <button
          type="button"
          title={t("editor.bullet")}
          aria-label={t("editor.bullet")}
          onClick={() => runToolbarAction(kind, "bullet")}
          className={btn}
        >
          <List className="size-3.5" />
        </button>
        <button
          type="button"
          title={t("editor.numbered")}
          aria-label={t("editor.numbered")}
          onClick={() => runToolbarAction(kind, "numbered")}
          className={btn}
        >
          <ListOrdered className="size-3.5" />
        </button>
        <button
          type="button"
          title={t("editor.checklist")}
          aria-label={t("editor.checklist")}
          onClick={() => runToolbarAction(kind, "check")}
          className={btn}
        >
          <ListChecks className="size-3.5" />
        </button>
        <button
          type="button"
          title={t("editor.timestamp")}
          aria-label={t("editor.timestamp")}
          onClick={() => runToolbarAction(kind, "stamp")}
          className={btn}
        >
          <Clock className="size-3.5" />
        </button>
        <button
          type="button"
          title={full ? t("editor.collapse") : t("editor.expand")}
          aria-label={full ? t("editor.collapse") : t("editor.expand")}
          aria-pressed={full}
          onClick={onToggleFull}
          className={btn}
        >
          {full ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
        </button>
      </div>
    );
  };

  const historyPreview = historyRows.find((row) => row.id === historyPick) ?? null;

  const headings = headingsOf(detail?.content_md ?? "");

  const statsSource = allItems.length > 0 ? allItems : items;

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    // #12: the workspace-wide list is authoritative; local counts only fill in tags the server
    // has not reported yet (an offline page, or a note created a moment ago).
    for (const row of globalTags) counts.set(row.tag, row.count);
    for (const item of statsSource) {
      for (const tag of tagsOf(item)) {
        if (!counts.has(tag)) counts.set(tag, 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag]) => tag);
  }, [statsSource, globalTags]);

  const agentCount = useMemo(() => new Set(statsSource.map((i) => i.last_actor)).size, [statsSource]);

  const scopedItems = scope === "pinned" ? items.filter((item) => Boolean(item.pinned)) : items;
  const visibleItems = tagFilter ? scopedItems.filter((i) => tagsOf(i).includes(tagFilter)) : scopedItems;

  // Distinct actors across the loaded notes, for the sidebar filter.
  const actorOptions = useMemo(() => {
    const seen = new Set<string>();
    for (const item of statsSource) if (item.last_actor) seen.add(item.last_actor);
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [statsSource]);

  // Folder tree: `paths` already carries every ancestor, so a folder with no direct note
  // still renders as a clickable node.
  const folderChildren = useMemo(() => {
    const counts = new Map<string, FolderRow>();
    for (const row of folders) counts.set(row.folder, row);
    const children = new Map<string, string[]>();
    for (const path of folderPaths) {
      if (!path) continue;
      const cut = path.lastIndexOf("/");
      const parent = cut === -1 ? "" : path.slice(0, cut);
      const list = children.get(parent);
      if (list) list.push(path);
      else children.set(parent, [path]);
    }
    for (const list of children.values()) list.sort((a, b) => a.localeCompare(b));
    return { children, counts };
  }, [folders, folderPaths]);

  const renderFolderNodes = (parent: string, depth: number, onClose?: () => void): ReactNode =>
    (folderChildren.children.get(parent) ?? []).map((path) => {
      const label = path.slice(path.lastIndexOf("/") + 1);
      const row = folderChildren.counts.get(path);
      const hasChildren = (folderChildren.children.get(path) ?? []).length > 0;
      const collapsed = collapsedFolders.includes(path);
      const active = folderFilter === path;
      return (
        <div key={path} className="flex flex-col">
          <div
            className={`flex min-h-[28px] items-center gap-1 rounded-lg pr-1 ${active ? "stitch-accent-soft" : "hover:bg-white/5"}`}
            style={{ paddingLeft: 6 + depth * 12 }}
          >
            <button
              type="button"
              aria-label={collapsed ? t("folder.expand") : t("folder.collapse")}
              onClick={() => (hasChildren ? toggleFolderCollapse(path) : undefined)}
              className={`flex size-5 shrink-0 items-center justify-center ${hasChildren ? "" : "opacity-0"}`}
            >
              <ChevronRight className={`size-3.5 transition-transform ${collapsed ? "" : "rotate-90"}`} />
            </button>
            <button
              type="button"
              onClick={() => {
                selectFolder(path);
                onClose?.();
              }}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left text-[12.5px]"
            >
              {hasChildren && !collapsed ? (
                <FolderOpen className="size-3.5 shrink-0 opacity-70" />
              ) : (
                <Folder className="size-3.5 shrink-0 opacity-70" />
              )}
              <span className="truncate">{label}</span>
              {row && row.count > 0 && (
                <span className="stitch-tabular ml-auto shrink-0 text-[10.5px]" style={{ color: "var(--muted)" }}>
                  {row.count}
                </span>
              )}
            </button>
          </div>
          {hasChildren && !collapsed && renderFolderNodes(path, depth + 1, onClose)}
        </div>
      );
    });

  const sidebar = (onClose?: () => void) => (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0">
        <div className="mb-2 flex items-center gap-2 px-2">
          <img src="/logo.png" alt="" width={24} height={24} className="size-6 shrink-0 rounded-md" />
          <span className="text-[13px] font-bold tracking-wide">{t("app.title")}</span>
        </div>
        <div className="relative mb-2.5 flex items-center justify-between gap-2 px-1">
          <button
            type="button"
            aria-expanded={accountMenuOpen}
            onClick={() => {
              setAccountMenuOpen((v) => !v);
              setAccountSub("none");
            }}
            className="flex min-w-0 items-center gap-2.5 rounded-xl px-1.5 py-1 text-left transition-colors hover:bg-white/5"
          >
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[12px] font-bold"
              style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-soft-text)" }}
              aria-hidden="true"
            >
              H
            </span>
            <span className="flex min-w-0 flex-col leading-tight">
              <span className="flex items-center gap-1 text-[13px] font-bold tracking-wide">
                {t("sidebar.owner")}
                <ChevronDown className={`size-3.5 opacity-60 transition-transform ${accountMenuOpen ? "rotate-180" : ""}`} />
              </span>
              <span className="truncate text-xs" style={{ color: "var(--muted)" }}>
                {t("app.subtitle")}
              </span>
            </span>
          </button>
          {onClose && (
            <button
              type="button"
              aria-label="Close menu"
              onClick={onClose}
              className="stitch-btn h-9 w-9 hover:opacity-80"
            >
              <X className="size-5" />
            </button>
          )}

          {accountMenuOpen && (
            <>
              <div
                className="fixed inset-0 z-40"
                onClick={() => {
                  setAccountMenuOpen(false);
                  setAccountSub("none");
                }}
                aria-hidden="true"
              />
              <div
                role="menu"
                className="absolute left-0 right-0 top-full z-50 mt-2 overflow-hidden rounded-2xl border shadow-2xl"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div className="flex items-center gap-3 border-b px-4 py-3.5" style={{ borderColor: "var(--border)" }}>
                  <span
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-sm font-bold"
                    style={{ backgroundColor: "var(--accent-soft)", color: "var(--accent-soft-text)" }}
                  >
                    H
                  </span>
                  <div className="min-w-0">
                    <div className="text-sm font-bold">{t("sidebar.owner")}</div>
                    <div className="truncate text-xs" style={{ color: "var(--muted)" }}>
                      {t("app.subtitle")}
                    </div>
                  </div>
                </div>

                <div className="flex flex-col p-1.5 text-[13px]">
                  <button
                    type="button"
                    onClick={() => setAccountSub((s) => (s === "token" ? "none" : "token"))}
                    className="flex h-10 items-center justify-between rounded-xl px-3 hover:bg-white/5"
                  >
                    <span className="flex items-center gap-2.5">
                      <KeyRound className="size-4 opacity-75" />
                      {t("token.label")}
                    </span>
                    <ChevronRight className={`size-4 opacity-60 transition-transform ${accountSub === "token" ? "rotate-90" : ""}`} />
                  </button>
                  {accountSub === "token" && (
                    <div className="px-2 pb-2 pt-1">
                      <input
                        type="password"
                        aria-label={t("token.label")}
                        value={token}
                        onChange={(e) => {
                          setToken(e.target.value);
                          localStorage.setItem("sn2.token", e.target.value);
                        }}
                        placeholder={t("token.placeholder")}
                        className="h-9 w-full rounded-lg border px-2.5 text-xs outline-none"
                        style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                      />
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setAccountSub((s) => (s === "theme" ? "none" : "theme"))}
                    className="flex h-10 items-center justify-between rounded-xl px-3 hover:bg-white/5"
                  >
                    <span className="flex items-center gap-2.5">
                      <Palette className="size-4 opacity-75" />
                      {t("theme.label")}
                    </span>
                    <span className="flex items-center gap-1 text-xs" style={{ color: "var(--muted)" }}>
                      {THEMES.find((th) => th.id === theme)?.[locale === "ko" ? "ko" : "en"] ?? theme}
                      <ChevronRight className={`size-4 opacity-60 transition-transform ${accountSub === "theme" ? "rotate-90" : ""}`} />
                    </span>
                  </button>
                  {accountSub === "theme" && (
                    <div className="mx-2 mb-1.5 flex flex-col gap-0.5 rounded-xl border p-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}>
                      {THEMES.map((th) => (
                        <button
                          key={th.id}
                          type="button"
                          onClick={() => setTheme(th.id)}
                          className={`flex h-8 items-center justify-between rounded-lg px-2.5 text-xs ${
                            theme === th.id ? "stitch-accent-soft font-semibold" : "hover:bg-white/5"
                          }`}
                        >
                          <span>{locale === "ko" ? th.ko : th.en}</span>
                          {theme === th.id && <Check className="size-3.5" />}
                        </button>
                      ))}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setAccountSub((s) => (s === "lang" ? "none" : "lang"))}
                    className="flex h-10 items-center justify-between rounded-xl px-3 hover:bg-white/5"
                  >
                    <span className="flex items-center gap-2.5">
                      <Globe className="size-4 opacity-75" />
                      {t("lang.label")}
                    </span>
                    <span className="flex items-center gap-1 text-xs" style={{ color: "var(--muted)" }}>
                      {LOCALE_OPTIONS.find((o) => o.id === locale)?.label ?? "English"}
                      <ChevronRight className={`size-4 opacity-60 transition-transform ${accountSub === "lang" ? "rotate-90" : ""}`} />
                    </span>
                  </button>
                  {accountSub === "lang" && (
                    <div className="mx-2 mb-1.5 flex flex-col gap-0.5 rounded-xl border p-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}>
                      {LOCALE_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            setLocale(opt.id);
                            setAccountSub("none");
                          }}
                          className={`flex h-8 items-center justify-between rounded-lg px-2.5 text-xs ${
                            locale === opt.id ? "stitch-accent-soft font-semibold" : "hover:bg-white/5"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {locale === opt.id && <Check className="size-3.5" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex flex-col border-t p-1.5 text-[13px]" style={{ borderColor: "var(--border)" }}>
                  <button
                    type="button"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      setAccountSub("none");
                      onClose?.();
                      openInvite();
                    }}
                    className="flex h-10 items-center justify-between gap-2.5 rounded-xl px-3 hover:bg-white/5"
                  >
                    <span className="flex min-w-0 items-center gap-2.5">
                      <UserPlus className="size-4 shrink-0 opacity-75" />
                      <span className="truncate">{t("invite.menu")}</span>
                    </span>
                    {myRole && (
                      <span className="shrink-0 text-[11px]" style={{ color: "var(--muted)" }}>
                        {roleLabel(myRole)}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      setAccountSub("none");
                      onClose?.();
                      void openTrash();
                    }}
                    className="flex h-10 items-center gap-2.5 rounded-xl px-3 hover:bg-white/5"
                  >
                    <Trash2 className="size-4 opacity-75" />
                    {t("trash.menu")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      onClose?.();
                      void exportObsidian();
                    }}
                    className="flex h-10 items-center gap-2.5 rounded-xl px-3 hover:bg-white/5"
                  >
                    <Download className="size-4 opacity-75" />
                    {t("nav.export")}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      onClose?.();
                      setImportOpen(true);
                    }}
                    className="flex h-10 items-center gap-2.5 rounded-xl px-3 hover:bg-white/5"
                  >
                    <Upload className="size-4 opacity-75" />
                    {t("nav.import")}
                  </button>
                </div>

                <div className="flex items-center justify-between border-t px-4 py-2.5 text-xs" style={{ borderColor: "var(--border)", color: "var(--muted)" }}>
                  <span>Braidlog</span>
                  <span>MIT</span>
                </div>
                <div
                  className="flex items-center gap-2 border-t px-4 py-1.5 text-[11px]"
                  style={{ borderColor: "var(--border)", color: "var(--muted)" }}
                >
                  <a
                    href="https://github.com/aipodobong/braidlog/issues/new"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:underline"
                  >
                    {t("support.bug")}
                  </a>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <a href="mailto:podobong@gmail.com" className="hover:underline">
                    {t("support.email")}
                  </a>
                </div>
              </div>
            </>
          )}
        </div>

      </div>
      {/* One scroll column below the header: sections never shrink or clip. */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2">
        {/* 3-column stats summary */}
        <div
          className="mb-2.5 grid grid-cols-3 overflow-hidden rounded-xl border"
          style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
        >
          {[
            { value: workspaceTotal ?? totalNotes, label: t("stats.notes") },
            { value: agentCount, label: t("stats.agents") },
            { value: allTags.length, label: t("stats.tags") },
          ].map((stat, idx) => (
            <div
              key={stat.label}
              className="flex flex-col items-center justify-center gap-0.5 px-1 py-2"
              style={idx > 0 ? { borderLeft: "1px solid var(--border)" } : undefined}
            >
              <span className="stitch-tabular text-[19px] font-bold leading-none">{stat.value}</span>
              <span className="text-xs" style={{ color: "var(--muted)" }}>
                {stat.label}
              </span>
            </div>
          ))}
        </div>

        <nav className="flex shrink-0 flex-col gap-0.5 text-[13px]">
          {(
            [
              { id: "all" as const, label: t("nav.notes"), icon: <LayoutGrid className="size-[17px]" /> },
              { id: "pinned" as const, label: t("nav.pinned"), icon: <Pin className="size-[17px]" /> },
              { id: "archived" as const, label: t("nav.archived"), icon: <Archive className="size-[17px]" /> },
              { id: "activity" as const, label: t("nav.activity"), icon: <Activity className="size-[17px]" /> },
            ]
          ).map((entry) => (
            <button
              key={entry.id}
              type="button"
              aria-pressed={!selectedId && scope === entry.id}
              onClick={() => {
                if (selectedId) closeDetail();
                if (entry.id === "all") {
                  // "All notes" is the workspace view: clear every narrowing filter.
                  setSearch("");
                  setSearchText("");
                  setTagFilter(null);
                  setFolderFilter(null);
                  setActorFilter(null);
                  setScope("all");
                  void loadList("", { scope: "all", folder: null, actor: null });
                } else {
                  applyScope(entry.id);
                }
                onClose?.();
              }}
              className={`flex h-[34px] items-center gap-2.5 rounded-lg px-2.5 text-left font-medium ${
                !selectedId && scope === entry.id ? "stitch-accent-soft" : "hover:opacity-80"
              }`}
            >
              {entry.icon} {entry.label}
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              onClose?.();
              void openStats();
            }}
            className="flex h-[34px] items-center gap-2.5 rounded-lg px-2.5 text-left font-medium hover:opacity-80"
          >
            <BarChart3 className="size-[17px]" /> {t("nav.stats")}
          </button>
        </nav>

        {/* Folder tree — click to filter, chevron to fold. */}
        <div className="mt-3 flex shrink-0 flex-col">
          <div className="mb-1 flex items-center justify-between px-1 text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--muted)" }}>
            <span>{t("sidebar.folders")}</span>
            <span className="stitch-tabular text-[10px]">{folders.length}</span>
          </div>
          <div className="flex flex-col gap-0.5">
            <button
              type="button"
              aria-pressed={folderFilter === null}
              onClick={() => {
                selectFolder(null);
                onClose?.();
              }}
              className={`flex min-h-[28px] items-center gap-2 rounded-lg px-2 py-1 text-left text-[12.5px] ${
                folderFilter === null ? "stitch-accent-soft" : "hover:opacity-80"
              }`}
            >
              <FolderOpen className="size-3.5 opacity-70" />
              {t("folder.root")}
            </button>
            {renderFolderNodes("", 0, onClose)}
            {folderPaths.filter(Boolean).length === 0 && (
              <span className="px-2 py-1 text-[11.5px]" style={{ color: "var(--muted)" }}>
                {t("folder.empty")}
              </span>
            )}
          </div>
        </div>

        {/* Actor filter */}
        {actorOptions.length > 0 && (
          <div className="mt-3 flex shrink-0 flex-col">
            <div className="mb-1 px-1 text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--muted)" }}>
              {t("sidebar.actors")}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                aria-pressed={actorFilter === null}
                onClick={() => {
                  selectActor(null);
                  onClose?.();
                }}
                className={`h-7 rounded-full border px-2.5 text-[11px] ${actorFilter === null ? "stitch-accent-soft" : ""}`}
                style={{ borderColor: "var(--border)" }}
              >
                {t("actor.all")}
              </button>
              {actorOptions.map((actor) => (
                <button
                  key={actor}
                  type="button"
                  aria-pressed={actorFilter === actor}
                  onClick={() => {
                    selectActor(actorFilter === actor ? null : actor);
                    onClose?.();
                  }}
                  className={`h-7 max-w-full truncate rounded-full border px-2.5 text-[11px] ${
                    actorFilter === actor ? "stitch-accent-soft" : ""
                  }`}
                  style={{ borderColor: "var(--border)" }}
                >
                  🤖 {actor}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Tag filter section */}
        <div className="mt-3 flex shrink-0 flex-col">
          <div className="mb-1 px-1 text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--muted)" }}>
            {t("sidebar.tagSection")}
          </div>
          <div className="flex flex-col gap-1">
            <button
              type="button"
              aria-pressed={tagFilter === null}
              onClick={() => setTagFilter(null)}
              className={`flex min-h-[28px] items-center gap-2 rounded-lg px-2.5 py-1 text-left text-[12.5px] ${
                tagFilter === null ? "stitch-accent-soft" : "hover:opacity-80"
              }`}
            >
              <span className="w-3 text-center" style={{ color: "var(--muted)" }}>
                #
              </span>
              {t("tag.all")}
            </button>
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                aria-pressed={tagFilter === tag}
                onClick={() => {
                  toggleTag(tag);
                  onClose?.();
                }}
                className={`flex min-h-[28px] items-center gap-2 rounded-lg px-2.5 py-1 text-left text-[12.5px] ${
                  tagFilter === tag ? "stitch-accent-soft" : "hover:opacity-80"
                }`}
              >
                <span className="w-3 text-center" style={{ color: "var(--muted)" }}>
                  #
                </span>
                <span className="truncate">{tag}</span>
              </button>
            ))}
            {allTags.length === 0 && (
              <span className="px-2.5 py-1 text-[12px]" style={{ color: "var(--muted)" }}>
                {t("note.noTags")}
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="flex h-dvh w-full overflow-hidden">
      <input
        ref={toolbarFileRef}
        type="file"
        className="hidden"
        onChange={(e) => void handleEditorFile(e.target.files)}
      />
      {/* Desktop Sidebar */}
      <aside
        className="hidden w-64 shrink-0 flex-col border-r p-3 md:flex"
        style={{ backgroundColor: "var(--sidebar)", borderColor: "var(--border)" }}
      >
        {sidebar()}
      </aside>

      {/* Mobile Drawer (left swipe + outside tap, zero flash) */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div className="fixed inset-0 bg-black/45" onClick={() => setDrawerOpen(false)} />
          <div
            className="stitch-sidebar relative z-10 flex h-full w-[84%] max-w-[320px] flex-col border-r p-4 shadow-xl"
            style={{
              transform: dragX !== 0 ? `translateX(${dragX}px)` : undefined,
              transition: dragging ? "none" : "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
            onTouchStart={(e) => {
              const tc = e.touches[0];
              if (!tc) return;
              swipeRef.current = { x: tc.clientX, y: tc.clientY, active: null };
              setDragging(false);
            }}
            onTouchMove={(e) => {
              const tc = e.touches[0];
              if (!tc) return;
              const dx = tc.clientX - swipeRef.current.x;
              const dy = tc.clientY - swipeRef.current.y;
              if (swipeRef.current.active === null) {
                if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
                swipeRef.current.active = Math.abs(dx) > Math.abs(dy) && dx < 0;
              }
              if (!swipeRef.current.active) return;
              setDragging(true);
              setDragX(Math.min(0, dx));
            }}
            onTouchEnd={() => {
              const close = swipeRef.current.active === true && dragX < -48;
              swipeRef.current.active = null;
              setDragging(false);
              if (close) {
                setDragX(-320);
                setDrawerOpen(false);
                window.setTimeout(() => setDragX(0), 250);
                return;
              }
              setDragX(0);
            }}
          >
            {sidebar(() => setDrawerOpen(false))}
          </div>
        </div>
      )}

      {/* Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header
          className="flex h-14 shrink-0 items-center justify-between gap-2 border-b px-3 sm:px-4"
          style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
        >
          <div className="flex min-w-0 items-center gap-1">
            {!selectedId && (
              <div className="md:hidden">
                <button
                  type="button"
                  aria-label="Open menu"
                  onClick={() => setDrawerOpen(true)}
                  className="stitch-btn h-9 w-9 hover:opacity-80"
                >
                  <Menu className="size-5" />
                </button>
              </div>
            )}
            {selectedId && detail ? (
              <>
                <button
                  type="button"
                  aria-label={t("note.back")}
                  onClick={closeDetail}
                  className="stitch-btn h-9 w-9 hover:opacity-80"
                >
                  <ArrowLeft className="size-5" />
                </button>
                <span className="truncate text-[14px] font-semibold">{detail.title}</span>
              </>
            ) : (
              <>
                <span
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center"
                  style={{ color: "var(--muted)" }}
                  aria-hidden="true"
                >
                  <LayoutGrid className="size-[18px]" />
                </span>
                <span className="truncate text-[15px] font-semibold">{t("title.notes")}</span>
              </>
            )}
          </div>

          <div className="flex items-center gap-1">
            {!selectedId && (
              <button
                type="button"
                aria-label={searchOpen ? t("search.close") : t("search.open")}
                aria-pressed={searchOpen}
                onClick={toggleSearch}
                className={`stitch-btn h-9 w-9 ${searchOpen ? "stitch-accent-soft" : "hover:opacity-80"}`}
              >
                <span className="relative inline-flex">
                  <Search className="size-[19px]" />
                  {search && (
                    <span
                      className="absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: "var(--accent)" }}
                    />
                  )}
                </span>
              </button>
            )}
            <div className="relative">
              <button
                type="button"
                aria-label={t("theme.label")}
                aria-expanded={themeMenuOpen}
                onClick={() => setThemeMenuOpen((v) => !v)}
                className="stitch-btn h-9 w-9 hover:opacity-80"
              >
                <Palette className="size-[19px]" />
              </button>
              {themeMenuOpen && (
                <div className="stitch-card absolute right-0 top-full z-40 mt-1.5 w-48 p-1.5 shadow-lg">
                  {THEMES.map((th) => (
                    <button
                      key={th.id}
                      type="button"
                      onClick={() => {
                        setTheme(th.id);
                        setThemeMenuOpen(false);
                      }}
                      className={`stitch-btn w-full justify-start px-2.5 py-1.5 text-left ${
                        theme === th.id ? "stitch-accent-soft" : "hover:opacity-80"
                      }`}
                    >
                      {locale === "ko" ? th.ko : th.en}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </header>

        <main ref={mainRef} className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-5">
          {!selectedId && scope === "activity" ? (
            <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[13px] font-semibold">
                  <Activity className="size-4" /> {t("activity.title")}
                </span>
                <button
                  type="button"
                  onClick={() => void loadActivity()}
                  disabled={activityLoading}
                  className="stitch-btn h-8 px-3 text-[11px]"
                  style={{ backgroundColor: "var(--surface-2)" }}
                >
                  {activityLoading ? t("common.loadingMore") : t("activity.refresh")}
                </button>
              </div>
              {activityError ? (
                <div className="stitch-card flex flex-col items-center gap-2 px-4 py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>
                  <span>{t("error.loadFailed")}</span>
                  <button
                    type="button"
                    onClick={() => void loadActivity()}
                    className="stitch-btn h-8 px-3 text-xs"
                    style={{ backgroundColor: "var(--surface-2)" }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : activityRows.length === 0 ? (
                <div className="stitch-card px-4 py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>
                  {activityLoading ? t("common.loadingMore") : t("activity.empty")}
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {activityRows.map((row) => (
                    <button
                      key={`${row.action}-${row.id}`}
                      type="button"
                      onClick={() => void openDetail(row.memo_id)}
                      className="stitch-card flex items-center gap-2.5 p-2.5 text-left hover:opacity-90"
                    >
                      <span
                        className="flex size-7 shrink-0 items-center justify-center rounded-full text-[11px]"
                        style={{ backgroundColor: "var(--surface-2)" }}
                      >
                        {row.action === "comment" ? "💬" : row.action === "delete" ? "🗑" : "✏️"}
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col leading-tight">
                        <span className="truncate text-[13px] font-medium">{row.title}</span>
                        <span className="truncate text-[11px]" style={{ color: "var(--muted)" }}>
                          {row.action === "comment"
                            ? `${t("activity.comment")}${row.snippet ? ` · ${row.snippet}` : ""}`
                            : `${t("activity.edit")}${row.version ? ` · v${row.version}` : ""}`}
                        </span>
                      </span>
                      <span
                        className="shrink-0 whitespace-nowrap text-right text-[10.5px]"
                        style={{ color: "var(--muted)" }}
                      >
                        <span className="block max-w-[84px] truncate sm:max-w-[160px]" title={row.actor}>
                          🤖 {row.actor}
                        </span>
                        <time className="stitch-tabular" dateTime={row.created_at}>
                          {formatStamp(row.created_at, locale)}
                        </time>
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : !selectedId ? (
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-3">
              {/* Search bar */}
              {searchOpen && (
                <div
                  className="stitch-card flex h-11 items-center gap-2 px-3"
                  style={{ borderColor: search ? "var(--accent)" : undefined }}
                >
                  <Search className="size-4 shrink-0" style={{ color: "var(--muted)" }} />
                  <input
                    ref={searchRef}
                    value={searchText}
                    onChange={(e) => setSearchText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") applySearch(searchText.trim());
                      if (e.key === "Escape") {
                        setSearchOpen(false);
                        clearSearch();
                      }
                    }}
                    placeholder={t("search.placeholder")}
                    className="h-full min-w-0 flex-1 bg-transparent text-[13px] outline-none"
                  />
                  {(searchText || search) && (
                    <button
                      type="button"
                      aria-label={t("search.clear")}
                      onClick={() => {
                        clearSearch();
                        searchRef.current?.focus();
                      }}
                      className="stitch-btn h-8 w-8 shrink-0 hover:opacity-80"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => applySearch(searchText.trim())}
                    className="stitch-btn h-8 shrink-0 px-3 text-white"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    {locale === "ko" ? "검색" : "Search"}
                  </button>
                </div>
              )}

              {/* Applied filter chips: keyword, tag, folder, actor, scope */}
              {(search || tagFilter || folderFilter !== null || actorFilter || scope !== "all") && (
                <div className="flex flex-wrap items-center gap-1.5 text-[12px]" style={{ color: "var(--muted)" }}>
                  {search && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}>
                      “{search}”
                      <button type="button" aria-label={t("search.clear")} onClick={clearSearch} className="hover:opacity-80">
                        <X className="size-3.5" />
                      </button>
                    </span>
                  )}
                  {tagFilter && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}>
                      #{tagFilter}
                      <button type="button" aria-label={t("search.clear")} onClick={() => setTagFilter(null)} className="hover:opacity-80">
                        <X className="size-3.5" />
                      </button>
                    </span>
                  )}
                  {folderFilter !== null && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}>
                      <Folder className="size-3" /> {folderFilter || t("folder.root")}
                      <button type="button" aria-label={t("search.clear")} onClick={() => selectFolder(null)} className="hover:opacity-80">
                        <X className="size-3.5" />
                      </button>
                    </span>
                  )}
                  {actorFilter && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}>
                      🤖 {actorFilter}
                      <button type="button" aria-label={t("search.clear")} onClick={() => selectActor(null)} className="hover:opacity-80">
                        <X className="size-3.5" />
                      </button>
                    </span>
                  )}
                  {scope !== "all" && (
                    <span className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1" style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}>
                      {scope === "pinned" ? t("nav.pinned") : t("nav.archived")}
                      <button type="button" aria-label={t("search.clear")} onClick={() => applyScope("all")} className="hover:opacity-80">
                        <X className="size-3.5" />
                      </button>
                    </span>
                  )}
                  <span>
                    {visibleItems.length} {t("search.results")}
                  </span>
                </div>
              )}

              {/* Composer */}
              <div
                className={
                  composerFull
                    ? "stitch-card fixed inset-0 z-40 flex flex-col gap-2 rounded-none p-3 sm:p-4"
                    : "stitch-card p-3.5"
                }
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div
                    role="group"
                    aria-label={t("editor.mode")}
                    className="flex h-8 items-center gap-0.5 rounded-lg border p-0.5"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    {(["write", "preview"] as const).map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        aria-pressed={composerTab === tab}
                        onClick={() => setComposerTab(tab)}
                        className={`stitch-btn h-7 px-2.5 text-[11px] ${composerTab === tab ? "stitch-accent-soft" : ""}`}
                      >
                        {tab === "write" ? t("editor.write") : t("editor.preview")}
                      </button>
                    ))}
                  </div>
                  <input
                    value={composerFolder}
                    onChange={(e) => setComposerFolder(e.target.value)}
                    placeholder={t("note.folderPlaceholder")}
                    aria-label={t("note.folderPlaceholder")}
                    className="h-8 min-w-0 flex-1 rounded-lg border px-2 text-[11px] outline-none"
                    style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                  />
                  <label
                    className="ml-auto flex shrink-0 cursor-pointer items-center gap-1 text-[11px]"
                    style={{ color: "var(--muted)" }}
                    title={t("img.keepOriginalHint")}
                  >
                    <input
                      type="checkbox"
                      checked={keepOriginal}
                      onChange={(e) => setKeepOriginal(e.target.checked)}
                      className="size-3.5 cursor-pointer accent-[var(--accent)]"
                    />
                    {t("img.keepOriginal")}
                  </label>
                </div>
                {composerTab === "write" ? (
                  <textarea
                    ref={draftRef}
                    rows={composerFull ? 20 : 3}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onPaste={(e) => void handleEditorPaste("draft", e)}
                    onDrop={(e) => void handleEditorDrop("draft", e)}
                    placeholder={t("composer.placeholder")}
                    className={`w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none ${
                      composerFull ? "min-h-0 flex-1" : ""
                    }`}
                  />
                ) : (
                  <div
                    className={`min-h-[72px] overflow-y-auto rounded-lg border p-2.5 ${
                      composerFull ? "min-h-0 flex-1" : ""
                    }`}
                    style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                  >
                    {draft.trim() ? (
                      <MarkdownView
                        content={draft}
                        onWikiClick={handleWikiClick}
                        onImageClick={(src, alt) => setLightbox({ src, alt })}
                      />
                    ) : (
                      <span className="text-xs" style={{ color: "var(--muted)" }}>
                        {t("editor.previewEmpty")}
                      </span>
                    )}
                  </div>
                )}
                <div className="mt-2 flex flex-nowrap items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    {renderEditorToolbar("draft", composerFull, () => setComposerFull((v) => !v))}
                  </div>
                  <span className="hidden min-w-0 truncate text-xs sm:inline" style={{ color: "var(--muted)" }}>
                    {uploading
                      ? t("attach.uploading")
                      : demoMode
                        ? t("attach.disabledDemo")
                        : !blobEnabled
                          ? t("attach.disabledNoBlob")
                          : t("editor.pasteHint")}
                  </span>
                  <button
                    type="button"
                    disabled={submitting || !draft.trim()}
                    onClick={handleCreate}
                    aria-label={t("composer.submit")}
                    title={t("composer.submit")}
                    className="grid h-8 w-8 shrink-0 cursor-pointer place-items-center rounded-full text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    <Send className="size-4" />
                  </button>
                </div>
              </div>

              {/* Feed toolbar: count + list/gallery */}
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="truncate text-[12px]" style={{ color: "var(--muted)" }}>
                  {tagFilter
                    ? `#${tagFilter}`
                    : search
                      ? `${t("search.applied")} · “${search}”`
                      : `${visibleItems.length} / ${totalNotes}`}
                </span>
                <div
                  className="flex h-9 items-center gap-0.5 rounded-lg border p-0.5"
                  style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
                  role="group"
                  aria-label="View mode"
                >
                  <button
                    type="button"
                    aria-label={t("view.list")}
                    aria-pressed={viewMode === "list"}
                    onClick={() => {
                      setViewMode("list");
                      localStorage.setItem("sn2.view", "list");
                    }}
                    className={`stitch-btn h-full w-9 ${
                      viewMode === "list" ? "stitch-accent-soft" : "hover:opacity-80"
                    }`}
                    style={viewMode === "list" ? undefined : { color: "var(--muted)" }}
                  >
                    <List className="size-[18px]" />
                  </button>
                  <button
                    type="button"
                    aria-label={t("view.gallery")}
                    aria-pressed={viewMode === "gallery"}
                    onClick={() => {
                      setViewMode("gallery");
                      localStorage.setItem("sn2.view", "gallery");
                    }}
                    className={`stitch-btn h-full w-9 ${
                      viewMode === "gallery" ? "stitch-accent-soft" : "hover:opacity-80"
                    }`}
                    style={viewMode === "gallery" ? undefined : { color: "var(--muted)" }}
                  >
                    <LayoutGrid className="size-[18px]" />
                  </button>
                </div>
              </div>

              {/* Notes List / 2-col Mobile Gallery */}
              {listError ? (
                <div
                  role="alert"
                  className="stitch-card flex flex-col items-center gap-3 px-4 py-10 text-center text-[13px]"
                >
                  <span style={{ color: "var(--muted)" }}>
                    {listError === "auth" ? t("error.authRequired") : t("error.loadFailed")}
                  </span>
                  <button
                    type="button"
                    onClick={() => void loadList(search)}
                    className="stitch-btn h-9 px-3 text-xs"
                    style={{ backgroundColor: "var(--surface-2)" }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : listLoading && items.length === 0 ? (
                <div className="flex flex-col gap-2.5" aria-busy="true" aria-label="Loading notes">
                  {[0, 1, 2].map((n) => (
                    <div key={n} className="stitch-card animate-pulse p-3.5">
                      <div className="mb-2 h-3 w-1/3 rounded" style={{ backgroundColor: "var(--surface-2)" }} />
                      <div className="mb-2 h-4 w-2/3 rounded" style={{ backgroundColor: "var(--surface-2)" }} />
                      <div className="h-3 w-full rounded" style={{ backgroundColor: "var(--surface-2)" }} />
                    </div>
                  ))}
                </div>
              ) : visibleItems.length === 0 ? (
                <div className="stitch-card px-4 py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>
                  {tagFilter ? t("empty.filter") : search ? t("empty.search") : t("empty.notes")}
                </div>
              ) : (
                <>
                <div
                  className={
                    viewMode === "gallery"
                      ? "grid grid-cols-2 gap-3 lg:grid-cols-3 [&>*]:min-w-0"
                      : "flex flex-col gap-2.5"
                  }
                >
                  {visibleItems.map((item) => {
                    const itemTags = tagsOf(item).slice(0, 2);
                    return (
                      <article
                        key={item.id}
                        role="button"
                        tabIndex={0}
                        onClick={() => void openDetail(item.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            void openDetail(item.id);
                          }
                        }}
                        className="stitch-card flex cursor-pointer flex-col p-3.5 transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                      >
                        <div
                          className="mb-2 flex min-w-0 items-center justify-between gap-2 text-xs"
                          style={{ color: "var(--muted)" }}
                        >
                          <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                            {Boolean(item.pinned) && (
                              <Pin className="size-3 shrink-0" style={{ color: "var(--accent)" }} aria-label={t("note.pinned")} />
                            )}
                            <time className="stitch-tabular shrink-0" dateTime={item.updated_at}>
                              {formatStamp(item.updated_at, locale)}
                            </time>
                          </span>
                          <span className="min-w-0 truncate whitespace-nowrap">
                            {item.folder ? `${item.folder} · ` : ""}🤖 {item.last_actor} · v{item.version}
                          </span>
                        </div>
                        <h3
                          className={
                            viewMode === "gallery"
                              ? "line-clamp-3 text-[15.5px] font-semibold leading-snug"
                              : "truncate text-[15px] font-semibold"
                          }
                        >
                          {item.title}
                        </h3>
                        <div className="my-2 h-px shrink-0" style={{ backgroundColor: "var(--border)" }} />
                        <p
                          className="line-clamp-3 text-[12px] leading-relaxed"
                          style={{ color: "var(--muted)" }}
                        >
                          {item.summary_l0}
                        </p>
                        <div className="mt-2.5 flex items-end justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap gap-1">
                            {itemTags.map((tag) => (
                              <span
                                key={tag}
                                className="max-w-full truncate rounded-full px-1.5 py-0.5 text-xs"
                                style={{ backgroundColor: "var(--surface-2)", color: "var(--muted)" }}
                              >
                                #{tag}
                              </span>
                            ))}
                          </div>
                          <span
                            className="shrink-0 text-xs font-medium"
                            style={{ color: "var(--accent)" }}
                          >
                            {t("note.expand")} →
                          </span>
                        </div>
                      </article>
                    );
                  })}
                </div>
                {!tagFilter && nextCursor && (
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                    className="stitch-btn mt-3 h-10 w-full justify-center text-[13px] font-medium disabled:opacity-60"
                    style={{ backgroundColor: "var(--surface-2)", color: "var(--text)" }}
                  >
                    {loadingMore ? t("common.loadingMore") : t("common.loadMore")}
                  </button>
                )}
                </>
              )}
            </div>
          ) : detail ? (
            <div className="mx-auto flex max-w-5xl gap-0">
              <div
                className="min-w-0 flex-1 rounded-2xl border p-4 sm:p-6"
                style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div
                  className="mb-4 flex flex-col gap-2 border-b pb-3 sm:flex-row sm:items-center sm:justify-between"
                  style={{ borderColor: "var(--border)" }}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs" style={{ color: "var(--muted)" }}>
                    <span className="shrink-0 whitespace-nowrap">🤖 {detail.last_actor} · v{detail.version}</span>
                    {detail.folder ? (
                      <button
                        type="button"
                        onClick={() => {
                          setFolderFilter(detail.folder);
                          setScope("all");
                          closeDetail();
                          void loadList(search, { scope: "all", folder: detail.folder });
                        }}
                        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10.5px] hover:opacity-80"
                        style={{ borderColor: "var(--border)" }}
                        title={t("note.folder")}
                      >
                        <Folder className="size-3" /> {detail.folder}
                      </button>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-nowrap items-center justify-start gap-1.5">
                    {/* 상태: 핀 · 보관 — 배지 대신 버튼 자체가 활성 상태를 보여준다 */}
                    <button
                      type="button"
                      onClick={() => void setMemoFlag("pinned")}
                      disabled={demoMode}
                      aria-pressed={detail.pinned}
                      aria-label={detail.pinned ? t("note.unpin") : t("note.pin")}
                      title={detail.pinned ? t("note.unpin") : t("note.pin")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--surface-2)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                      style={
                        detail.pinned
                          ? { backgroundColor: "var(--accent-soft)", color: "var(--accent-soft-text)", borderColor: "var(--accent)" }
                          : { color: "var(--muted)" }
                      }
                    >
                      {detail.pinned ? <Pin className="size-4" fill="currentColor" /> : <Pin className="size-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => void setMemoFlag("status")}
                      disabled={demoMode}
                      aria-pressed={detail.status === "archived"}
                      aria-label={detail.status === "archived" ? t("note.unarchive") : t("note.archive")}
                      title={detail.status === "archived" ? t("note.unarchive") : t("note.archive")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--surface-2)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                      style={
                        detail.status === "archived"
                          ? { backgroundColor: "var(--accent-soft)", color: "var(--accent-soft-text)", borderColor: "var(--accent)" }
                          : { color: "var(--muted)" }
                      }
                    >
                      <Archive className="size-4" fill={detail.status === "archived" ? "currentColor" : "none"} />
                    </button>
                    <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border)]" />
                    <button
                      type="button"
                      onClick={() => void openHistory()}
                      aria-label={t("history.title")}
                      title={t("history.title")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--surface-2)]"
                      style={{ color: "var(--muted)" }}
                    >
                      <History className="size-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(detail.content_md);
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                      }}
                      aria-label={copied ? t("note.copied") : t("note.copy")}
                      title={copied ? t("note.copied") : t("note.copy")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--surface-2)]"
                      style={{ color: "var(--muted)" }}
                    >
                      {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditDraft(detail.content_md);
                        setEditFolder(detail.folder ?? "");
                        setEditFolderBase(detail.folder ?? "");
                        setEditorTab("write");
                        setEditError(null);
                        setEditConflict(null);
                        setEditing((v) => !v);
                      }}
                      disabled={demoMode}
                      aria-label={t("note.edit")}
                      title={demoMode ? t("note.editDemoNote") : t("note.edit")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--surface-2)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                      style={{ color: "var(--muted)" }}
                    >
                      <Pencil className="size-4" />
                    </button>
                    <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-[var(--border)]" />
                    <button
                      type="button"
                      onClick={handleInsight}
                      disabled={demoMode || insightLoading}
                      aria-label={t("note.insightRun")}
                      title={demoMode ? t("note.insightDemoNote") : t("note.insightRun")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-50 disabled:hover:bg-transparent"
                      style={{ color: "var(--accent-soft-text)" }}
                    >
                      <Sparkles className="size-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteOpen(true)}
                      disabled={demoMode}
                      aria-label={t("note.delete")}
                      title={demoMode ? t("note.deleteDemoNote") : t("note.delete")}
                      className="stitch-btn h-8 w-8 justify-center border border-transparent p-0 text-red-500 transition-colors hover:bg-[var(--surface-2)] disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                    >
                      <Trash2 className="size-4" />
                    </button>
                  </div>
                </div>

                {demoMode && (
                  <p className="mb-3 text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
                    {t("note.insightDemoNote")}
                  </p>
                )}

                {insightMd && (
                  <div
                    className="mb-5 rounded-xl border p-3.5"
                    style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                  >
                    <div className="mb-2 text-xs font-bold" style={{ color: "var(--accent)" }}>
                      ✨ {t("note.insight")}
                    </div>
                    <MarkdownView content={insightMd} onWikiClick={handleWikiClick} externalImageLabel={t("image.loadExternal")} />
                  </div>
                )}

                {editing ? (
                  <div
                    className={
                      editorFull
                        ? "fixed inset-0 z-40 flex flex-col gap-3 overflow-y-auto bg-[var(--bg)] p-3 sm:p-4"
                        : "flex flex-col gap-3"
                    }
                  >
                    {editError && (
                      <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--accent)", color: "var(--fg)" }}
                      >
                        <span className="min-w-0 flex-1">⚠ {editError}</span>
                        <button
                          type="button"
                          onClick={() => void reloadLatestEdit()}
                          className="stitch-btn h-8 shrink-0 px-3 text-xs"
                          style={{ backgroundColor: "var(--bg)" }}
                        >
                          {t("note.reloadLatest")}
                        </button>
                      </div>
                    )}
                    {editConflict && (
                      <div
                        role="group"
                        aria-label={t("note.conflictTitle")}
                        className="rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--accent)" }}
                      >
                        <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-2">
                          <span className="font-bold">{t("note.conflictTitle")}</span>
                          <span className="text-[11px]" style={{ color: "var(--muted)" }}>
                            {t("note.conflictHint")}
                          </span>
                        </div>
                        {editConflict.folderMine.trim() !== editConflict.folderTheirs.trim() && (
                          <p className="mb-1.5 text-[11px]" style={{ color: "var(--muted)" }}>
                            {t("note.conflictFolder")}: {t("note.conflictMine")}{" "}
                            <code>{editConflict.folderMine.trim() || "—"}</code> · {t("note.conflictTheirs")}{" "}
                            <code>{editConflict.folderTheirs.trim() || "—"}</code>
                          </p>
                        )}
                        <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px]" style={{ color: "var(--muted)" }}>
                          <span style={{ color: "#f87171" }}>− {t("note.conflictMine")}</span>
                          <span style={{ color: "#34d399" }}>+ {t("note.conflictTheirs")}</span>
                        </div>
                        <div
                          className="max-h-40 overflow-y-auto rounded-lg border p-2 font-mono text-[11px] leading-relaxed"
                          style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                        >
                          {lineDiff(editConflict.draft, editConflict.latest).map((row, idx) => (
                            <div
                              key={idx}
                              className="whitespace-pre-wrap px-1"
                              style={{
                                backgroundColor:
                                  row.type === "add"
                                    ? "rgba(52, 211, 153, 0.14)"
                                    : row.type === "del"
                                      ? "rgba(248, 113, 113, 0.14)"
                                      : undefined,
                                color: row.type === "add" ? "#34d399" : row.type === "del" ? "#f87171" : "var(--muted)",
                              }}
                            >
                              {`${row.type === "add" ? "+ " : row.type === "del" ? "- " : "  "}${row.text}`}
                            </div>
                          ))}
                        </div>
                        <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              // Put the user's own words back into the editor; the latest version is
                              // already the base, so the next save is a normal edit on top of it.
                              setEditDraft(editConflict.draft);
                              if (editConflict.folderMine.trim() !== editConflict.folderTheirs.trim()) {
                                setEditFolder(editConflict.folderMine);
                                setEditFolderBase(editConflict.folderTheirs);
                              }
                              setEditConflict(null);
                              showToast(t("note.conflictRestored"));
                            }}
                            className="stitch-btn h-8 px-3 text-xs text-white"
                            style={{ backgroundColor: "var(--accent)" }}
                          >
                            {t("note.conflictUseMine")}
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditConflict(null)}
                            className="stitch-btn h-8 px-3 text-xs"
                            style={{ backgroundColor: "var(--bg)" }}
                          >
                            {t("note.conflictUseTheirs")}
                          </button>
                        </div>
                      </div>
                    )}
                    <div className="flex items-center gap-1.5">
                      <div
                        role="group"
                        aria-label={t("editor.mode")}
                        className="flex h-8 items-center gap-0.5 rounded-lg border p-0.5"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                      >
                        {(["write", "preview"] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            aria-pressed={editorTab === tab}
                            onClick={() => setEditorTab(tab)}
                            className={`stitch-btn h-7 px-2.5 text-[11px] ${editorTab === tab ? "stitch-accent-soft" : ""}`}
                          >
                            {tab === "write" ? t("editor.write") : t("editor.preview")}
                          </button>
                        ))}
                      </div>
                      <input
                        value={editFolder}
                        onChange={(e) => setEditFolder(e.target.value)}
                        placeholder={t("note.folderPlaceholder")}
                        aria-label={t("note.folderPlaceholder")}
                        className="h-8 min-w-0 flex-1 rounded-lg border px-2 text-[11px] outline-none"
                        style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                      />
                      <label
                        className="ml-auto flex shrink-0 cursor-pointer items-center gap-1 text-[11px]"
                        style={{ color: "var(--muted)" }}
                        title={t("img.keepOriginalHint")}
                      >
                        <input
                          type="checkbox"
                          checked={keepOriginal}
                          onChange={(e) => setKeepOriginal(e.target.checked)}
                          className="size-3.5 cursor-pointer accent-[var(--accent)]"
                        />
                        {t("img.keepOriginal")}
                      </label>
                    </div>
                    {editorTab === "write" ? (
                      <textarea
                        ref={editRef}
                        rows={editorFull ? 24 : 16}
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        onPaste={(e) => void handleEditorPaste("edit", e)}
                        onDrop={(e) => void handleEditorDrop("edit", e)}
                        className={`w-full rounded-xl border p-3 font-mono text-[13px] leading-relaxed outline-none ${
                          editorFull ? "min-h-0 flex-1" : ""
                        }`}
                        style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                      />
                    ) : (
                      <div
                        className={`overflow-y-auto rounded-xl border p-3 ${editorFull ? "min-h-0 flex-1" : "min-h-[160px]"}`}
                        style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                      >
                        {editDraft.trim() ? (
                          <MarkdownView
                            content={editDraft}
                            onWikiClick={handleWikiClick}
                            onImageClick={(src, alt) => setLightbox({ src, alt })}
                            externalImageLabel={t("image.loadExternal")}
                          />
                        ) : (
                          <span className="text-xs" style={{ color: "var(--muted)" }}>
                            {t("editor.previewEmpty")}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="flex flex-nowrap items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        {renderEditorToolbar("edit", editorFull, () => setEditorFull((v) => !v))}
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditing(false);
                            setEditError(null);
                            setEditConflict(null);
                          }}
                          className="stitch-btn h-8 px-2.5 text-xs"
                          style={{ backgroundColor: "var(--surface-2)" }}
                        >
                          {t("note.cancel")}
                        </button>
                        <button
                          type="button"
                          disabled={editSaving || !editDraft.trim()}
                          onClick={() => void handleSaveEdit()}
                          className="stitch-btn h-8 px-3.5 text-xs text-white disabled:opacity-45"
                          style={{ backgroundColor: "var(--accent)" }}
                        >
                          {t("note.editSave")}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <MarkdownView
                    content={detail.content_md}
                    onWikiClick={handleWikiClick}
                    onToggleTask={demoMode ? undefined : toggleTaskAt}
                    onImageClick={(src, alt) => setLightbox({ src, alt })}
                    taskLabel={t("checklist.toggle")}
                    externalImageLabel={t("image.loadExternal")}
                  />
                )}

                {/* Comments — the note stays one voice; discussion sits underneath it. */}
                <section className="mt-6 border-t pt-4" style={{ borderColor: "var(--border)" }}>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-bold" style={{ color: "var(--muted)" }}>
                    <MessageSquare className="size-3.5" />
                    {t("comments.title")} · {comments.length}
                  </div>
                  <div className="flex flex-col gap-2">
                    {commentsLoading && comments.length === 0 && (
                      <span className="text-xs" style={{ color: "var(--muted)" }}>
                        {t("common.loadingMore")}
                      </span>
                    )}
                    {commentsError && (
                      <div className="flex flex-wrap items-center gap-2 text-xs" style={{ color: "var(--muted)" }}>
                        <span>{t("error.loadFailed")}</span>
                        <button
                          type="button"
                          onClick={() => {
                            if (detailId) void loadComments(detailId);
                          }}
                          className="stitch-btn h-7 px-2.5 text-[11px]"
                          style={{ backgroundColor: "var(--surface-2)" }}
                        >
                          {t("common.retry")}
                        </button>
                      </div>
                    )}
                    {!commentsLoading && !commentsError && comments.length === 0 && (
                      <span className="text-xs" style={{ color: "var(--muted)" }}>
                        {t("comments.empty")}
                      </span>
                    )}
                    {comments.map((cm) => (
                      <article
                        key={cm.id}
                        className="rounded-xl border p-2.5"
                        style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                      >
                        <div
                          className="mb-1 flex items-center justify-between gap-2 text-[11px]"
                          style={{ color: "var(--muted)" }}
                        >
                          <span className="truncate">🤖 {cm.author}</span>
                          <time className="stitch-tabular shrink-0" dateTime={cm.created_at}>
                            {formatStamp(cm.created_at, locale)}
                          </time>
                        </div>
                        <p className="whitespace-pre-wrap text-[13px] leading-relaxed">{cm.content}</p>
                      </article>
                    ))}
                  </div>
                  {demoMode ? (
                    <p className="mt-2 text-xs" style={{ color: "var(--muted)" }}>
                      {t("comments.demoDisabled")}
                    </p>
                  ) : (
                    <div className="mt-2 flex items-end gap-1.5">
                      <textarea
                        rows={2}
                        value={commentDraft}
                        onChange={(e) => setCommentDraft(e.target.value)}
                        placeholder={t("comments.placeholder")}
                        aria-label={t("comments.placeholder")}
                        className="min-w-0 flex-1 resize-none rounded-xl border p-2.5 text-[13px] leading-relaxed outline-none"
                        style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                      />
                      <button
                        type="button"
                        disabled={commentBusy || !commentDraft.trim()}
                        onClick={() => void postComment()}
                        aria-label={t("comments.send")}
                        title={t("comments.send")}
                        className="stitch-btn h-9 w-9 shrink-0 justify-center rounded-full text-white disabled:opacity-40"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        <Send className="size-4" />
                      </button>
                    </div>
                  )}
                </section>
              </div>

              {/* Desktop Draggable Outline Divider */}
              <div
                onMouseDown={(e) => {
                  e.preventDefault();
                  const startX = e.clientX;
                  const startW = outlineWidth;
                  const onMove = (mv: MouseEvent) => {
                    const next = Math.min(420, Math.max(160, startW - (mv.clientX - startX)));
                    setOutlineWidth(next);
                  };
                  const onUp = () => {
                    localStorage.setItem("sn2.outlineW", String(outlineWidth));
                    window.removeEventListener("mousemove", onMove);
                    window.removeEventListener("mouseup", onUp);
                  };
                  window.addEventListener("mousemove", onMove);
                  window.addEventListener("mouseup", onUp);
                }}
                className="hidden w-2 cursor-col-resize items-center justify-center lg:flex"
              >
                <div className="h-12 w-0.5 rounded-full" style={{ backgroundColor: "var(--border)" }} />
              </div>
              <aside
                className="hidden shrink-0 rounded-2xl border p-4 lg:block"
                style={{ width: outlineWidth, backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
              >
                <div className="mb-2 text-xs font-bold" style={{ color: "var(--muted)" }}>
                  {t("note.outline")}
                </div>
                {headings.length === 0 ? (
                  <div className="text-xs" style={{ color: "var(--muted)" }}>
                    {t("note.noOutline")}
                  </div>
                ) : (
                  <ul className="flex flex-col gap-1 text-xs">
                    {headings.map((h, idx) => (
                      <li key={idx}>
                        <button
                          type="button"
                          onClick={() => {
                            const hs = mainRef.current?.querySelectorAll("h1, h2, h3");
                            if (!hs) return;
                            for (const el of hs) {
                              if ((el.textContent ?? "").trim() === h.trim()) {
                                el.scrollIntoView({ behavior: "smooth", block: "start" });
                                break;
                              }
                            }
                          }}
                          className="w-full truncate rounded px-1.5 py-1 text-left hover:opacity-80"
                          style={{ color: "var(--muted)" }}
                        >
                          {h}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </aside>
            </div>
          ) : selectedId ? (
            <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-16 text-center">
              <span className="text-[13px]" style={{ color: "var(--muted)" }}>
                {detailLoading
                  ? t("note.loading")
                  : detailError === "notfound"
                    ? t("error.noteNotFound")
                    : t("error.loadFailed")}
              </span>
              {!detailLoading && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={closeDetail}
                    className="stitch-btn h-9 px-3 text-xs"
                    style={{ backgroundColor: "var(--surface-2)" }}
                  >
                    {t("note.back")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void openDetail(selectedId)}
                    className="stitch-btn h-9 px-3 text-xs text-white"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </main>
      </div>

      {/* Image Lightbox */}
      {lightbox && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={lightbox.alt || t("lightbox.title")}
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 p-4"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            aria-label={t("lightbox.close")}
            onClick={() => setLightbox(null)}
            className="absolute right-3 top-3 flex size-10 items-center justify-center rounded-full text-white/90 hover:bg-white/10"
          >
            <X className="size-5" />
          </button>
          <img
            src={lightbox.src}
            alt={lightbox.alt}
            className="max-h-[92vh] max-w-[94vw] rounded-lg object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
          {lightbox.alt && (
            <span className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/60 px-3 py-1 text-xs text-white/90">
              {lightbox.alt}
            </span>
          )}
        </div>
      )}

      {/* Delete Confirm Dialog */}
      {deleteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div
            className="w-full max-w-xs rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
          >
            <p className="mb-4 text-sm font-medium">{t("note.deleteConfirm")}</p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeleteOpen(false)}
                className="rounded-lg px-3 py-1.5 text-xs"
                style={{ backgroundColor: "var(--surface-2)" }}
              >
                {t("note.cancel")}
              </button>
              <button
                type="button"
                onClick={handleDelete}
                className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-semibold text-white"
              >
                {t("note.delete")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Wikilink L0 Preview */}
      {wikiPreview && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setWikiPreview(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border p-4 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-1 flex items-center justify-between gap-2">
              <div className="truncate text-sm font-bold">[[{wikiPreview.title}]]</div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setWikiPreview(null)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
              {wikiPreview.summary}
            </p>
          </div>
        </div>
      )}

      {/* Invite / Access Modal */}
      {inviteOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 sm:items-center"
          onClick={() => setInviteOpen(false)}
        >
          <div
            className="my-auto w-full max-w-md rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">{t("invite.title")}</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setInviteOpen(false)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            <p className="mb-3 text-[11px] leading-relaxed" style={{ color: "var(--muted)" }}>
              {t("invite.secureNote")}
            </p>

            {demoMode ? (
              <div className="flex flex-col gap-3">
                <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
                  {t("invite.demoDisabled")}
                </p>
                <button
                  type="button"
                  onClick={async () => {
                    const ok = await copyText(`${window.location.origin}/`);
                    setInviteMsg({
                      kind: ok ? "ok" : "err",
                      text: ok ? t("invite.humanLinkCopied") : t("error.actionFailed"),
                    });
                  }}
                  className="stitch-btn h-10 w-full justify-center gap-2 text-xs font-medium"
                  style={{ backgroundColor: "var(--surface-2)" }}
                >
                  <Copy className="size-4" /> {t("invite.copyDemoLink")}
                </button>
              </div>
            ) : (
              <>
                <div
                  className="mb-3 grid grid-cols-2 gap-1 rounded-xl border p-1"
                  style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                  role="group"
                  aria-label={t("invite.title")}
                >
                  {(["human", "agent"] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      aria-pressed={inviteKind === kind}
                      onClick={() => setInviteKind(kind)}
                      className={`flex h-9 items-center justify-center gap-1.5 rounded-lg text-xs font-medium ${
                        inviteKind === kind ? "stitch-accent-soft" : "hover:bg-white/5"
                      }`}
                    >
                      {kind === "human" ? <UserPlus className="size-3.5" /> : <Sparkles className="size-3.5" />}
                      {kind === "human" ? t("invite.human") : t("invite.agent")}
                    </button>
                  ))}
                </div>
                <label className="mb-1 block text-xs font-semibold" style={{ color: "var(--muted)" }}>
                  {t("invite.nameLabel")}
                </label>
                <input
                  value={inviteName}
                  maxLength={64}
                  onChange={(e) => setInviteName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void createInvite();
                  }}
                  placeholder={t("invite.nameLabel")}
                  className="h-9 w-full rounded-lg border px-2.5 text-xs outline-none"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                />
                <label className="mb-1 mt-3 block text-xs font-semibold" style={{ color: "var(--muted)" }}>
                  {t("invite.roleLabel")}
                </label>
                <select
                  value={inviteRole}
                  onChange={(e) => setInviteRole(e.target.value as Role)}
                  aria-label={t("invite.roleLabel")}
                  className="h-9 w-full rounded-lg border px-2 text-xs outline-none"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                >
                  <option value="read">{roleLabel("read")}</option>
                  <option value="write">{roleLabel("write")}</option>
                  <option value="admin">{roleLabel("admin")}</option>
                </select>
                <label className="mb-1 mt-3 block text-xs font-semibold" style={{ color: "var(--muted)" }}>
                  {t("invite.expiryLabel")}
                </label>
                <select
                  value={inviteExpiry}
                  onChange={(e) => setInviteExpiry(Number(e.target.value))}
                  aria-label={t("invite.expiryLabel")}
                  className="h-9 w-full rounded-lg border px-2 text-xs outline-none"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                >
                  <option value={0}>{t("invite.expiryNever")}</option>
                  <option value={30}>{t("invite.expiry30")}</option>
                  <option value={90}>{t("invite.expiry90")}</option>
                  <option value={365}>{t("invite.expiry365")}</option>
                </select>
                <p className="mt-1 text-[10.5px] leading-relaxed" style={{ color: "var(--muted)" }}>
                  {t("invite.expiryHint")}
                </p>
                <button
                  type="button"
                  disabled={inviteBusy}
                  onClick={() => void createInvite()}
                  className="stitch-btn mt-3 h-10 w-full justify-center gap-2 text-xs font-semibold text-white disabled:opacity-50"
                  style={{ backgroundColor: "var(--accent)" }}
                >
                  <UserPlus className="size-4" /> {t("invite.create")}
                </button>
              </>
            )}

            {inviteMsg && (
              <p
                role="status"
                className="mt-3 text-xs leading-relaxed"
                style={{ color: inviteMsg.kind === "ok" ? "#34d399" : "#f87171" }}
              >
                {inviteMsg.text}
              </p>
            )}

            {inviteOutput && (
              <div className="mt-2">
                <textarea
                  readOnly
                  rows={inviteKind === "agent" ? 7 : 2}
                  value={inviteOutput}
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label={t("invite.create")}
                  className="w-full resize-none rounded-lg border p-2 font-mono text-[11px] leading-relaxed"
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                />
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await copyText(inviteOutput);
                      if (ok) {
                        setInviteMsg({
                          kind: "ok",
                          text: inviteKind === "agent" ? t("invite.agentPromptCopied") : t("invite.humanLinkCopied"),
                        });
                      }
                    }}
                    className="stitch-btn h-8 gap-1.5 px-2.5 text-xs"
                    style={{ backgroundColor: "var(--surface-2)" }}
                  >
                    <Copy className="size-3.5" /> {t("invite.copyAgain")}
                  </button>
                  {inviteShare && typeof navigator !== "undefined" && "share" in navigator && (
                    <button
                      type="button"
                      onClick={() => void shareInvite()}
                      className="stitch-btn h-8 gap-1.5 px-2.5 text-xs"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      <Share2 className="size-3.5" /> {t("invite.share")}
                    </button>
                  )}
                </div>
              </div>
            )}

            {myRole === "admin" && (
              <div className="mt-4 border-t pt-3" style={{ borderColor: "var(--border)" }}>
                <div className="mb-2 text-xs font-bold" style={{ color: "var(--muted)" }}>
                  {t("invite.manage")}
                </div>
                {tokensLoading && tokens.length === 0 && (
                  <span className="text-xs" style={{ color: "var(--muted)" }}>
                    {t("common.loadingMore")}
                  </span>
                )}
                {tokensError && (
                  <div className="mb-1.5 flex flex-wrap items-center gap-2 text-xs" style={{ color: "var(--muted)" }}>
                    <span>{t("error.loadFailed")}</span>
                    <button
                      type="button"
                      onClick={() => void loadTokens()}
                      className="stitch-btn h-7 px-2.5 text-[11px]"
                      style={{ backgroundColor: "var(--bg)" }}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                )}
                {!tokensLoading && !tokensError && tokens.length === 0 && (
                  <span className="text-xs" style={{ color: "var(--muted)" }}>
                    {t("invite.noTokens")}
                  </span>
                )}
                <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
                  {tokens.map((tk) => (
                    <div
                      key={tk.id}
                      className="flex items-center gap-1.5 rounded-lg border p-1.5"
                      style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                    >
                      <span className="flex min-w-0 flex-1 flex-col leading-tight">
                        <span className="truncate text-xs">🤖 {tk.agent_id}</span>
                        <span className="truncate text-[10px]" style={{ color: tk.expired ? "#f87171" : "var(--muted)" }}>
                          {tk.expires_at
                            ? `${tk.expired ? t("invite.expired") : t("invite.expiresAt")} ${new Date(tk.expires_at).toLocaleDateString(
                                locale === "ko" ? "ko-KR" : locale === "ja" ? "ja-JP" : locale === "zh" ? "zh-CN" : locale === "es" ? "es-ES" : "en-US",
                                { year: "numeric", month: "short", day: "numeric" },
                              )}`
                            : t("invite.expiryNever")}
                        </span>
                      </span>
                      <select
                        value={tk.role}
                        onChange={(e) => void changeTokenRole(tk.id, e.target.value as Role)}
                        aria-label={`${tk.agent_id} · ${t("invite.roleLabel")}`}
                        className="h-7 shrink-0 rounded-md border px-1 text-[11px] outline-none"
                        style={{ borderColor: "var(--border)", backgroundColor: "var(--bg)" }}
                      >
                        <option value="read">{roleLabel("read")}</option>
                        <option value="write">{roleLabel("write")}</option>
                        <option value="admin">{roleLabel("admin")}</option>
                      </select>
                      <button
                        type="button"
                        onClick={() => void revokeToken(tk)}
                        aria-label={`${t("invite.revoke")} ${tk.agent_id}`}
                        title={t("invite.revoke")}
                        className="stitch-btn h-7 w-7 shrink-0 justify-center p-0 text-red-500"
                        style={{ backgroundColor: "var(--bg)" }}
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Trash Modal */}
      {trashOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 sm:items-center"
          onClick={() => setTrashOpen(false)}
        >
          <div
            className="my-auto w-full max-w-md rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">{t("trash.title")}</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setTrashOpen(false)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            {trashBusy && trashRows.length === 0 && (
              <span className="text-xs" style={{ color: "var(--muted)" }}>
                {t("common.loadingMore")}
              </span>
            )}
            {!trashBusy && trashRows.length === 0 && (
              <p className="py-4 text-center text-xs" style={{ color: "var(--muted)" }}>
                {t("trash.empty")}
              </p>
            )}
            <div className="flex max-h-[60vh] flex-col gap-1.5 overflow-y-auto">
              {trashRows.map((row) => (
                <div
                  key={row.id}
                  className="flex flex-col gap-1.5 rounded-xl border p-2.5"
                  style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
                >
                  <span className="truncate text-[13px] font-semibold">{row.title}</span>
                  <span className="truncate text-[11px]" style={{ color: "var(--muted)" }}>
                    🤖 {row.last_actor} · {formatStamp(row.updated_at, locale)}
                  </span>
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={trashBusy}
                      onClick={() => void restoreTrashed(row.id)}
                      className="stitch-btn h-8 gap-1.5 px-2.5 text-xs disabled:opacity-45"
                      style={{ backgroundColor: "var(--bg)" }}
                    >
                      <RotateCcw className="size-3.5" /> {t("trash.restore")}
                    </button>
                    {myRole === "admin" && (
                      <button
                        type="button"
                        disabled={trashBusy}
                        onClick={() => void purgeTrashed(row.id)}
                        title={t("trash.purgeConfirm")}
                        className="stitch-btn h-8 gap-1.5 px-2.5 text-xs text-red-500 disabled:opacity-45"
                        style={{ backgroundColor: "var(--bg)" }}
                      >
                        <Trash2 className="size-3.5" /> {t("trash.purge")}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {myRole !== "admin" && trashRows.length > 0 && (
              <p className="mt-2 text-[11px]" style={{ color: "var(--muted)" }}>
                {t("trash.adminOnly")}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Version History Modal */}
      {historyOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/50 p-4 sm:items-center"
          onClick={() => setHistoryOpen(false)}
        >
          <div
            className="my-auto w-full max-w-2xl rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">
                {t("history.title")}
                {historyCurrent !== null && (
                  <span className="ml-2 text-xs font-normal" style={{ color: "var(--muted)" }}>
                    {t("history.current")} v{historyCurrent}
                  </span>
                )}
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setHistoryOpen(false)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            {historyBusy && historyRows.length === 0 && (
              <span className="text-xs" style={{ color: "var(--muted)" }}>
                {t("common.loadingMore")}
              </span>
            )}
            {!historyBusy && historyRows.length === 0 && (
              <p className="py-6 text-center text-xs" style={{ color: "var(--muted)" }}>
                {t("history.empty")}
              </p>
            )}
            <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
              {historyRows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  aria-pressed={historyPick === row.id}
                  onClick={() => setHistoryPick(row.id)}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-xs ${
                    historyPick === row.id ? "stitch-accent-soft" : "hover:opacity-80"
                  }`}
                  style={{ borderColor: "var(--border)", backgroundColor: "var(--surface-2)" }}
                >
                  <span className="stitch-tabular shrink-0 font-semibold">v{row.version}</span>
                  <span className="min-w-0 flex-1 truncate" style={{ color: "var(--muted)" }}>
                    {row.reason} · 🤖 {row.actor}
                  </span>
                  <time className="shrink-0 text-[11px]" style={{ color: "var(--muted)" }} dateTime={row.created_at}>
                    {formatStamp(row.created_at, locale)}
                  </time>
                </button>
              ))}
            </div>
            {historyPreview && (
              <div className="mt-3">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-[11px]" style={{ color: "var(--muted)" }}>
                    {t("history.preview")} · v{historyPreview.version} → v{historyCurrent ?? "?"}
                  </span>
                  {historyPreview.content != null && (
                    <button
                      type="button"
                      aria-pressed={historyDiff}
                      onClick={() => setHistoryDiff((v) => !v)}
                      className={`stitch-btn h-7 px-2 text-[11px] ${historyDiff ? "stitch-accent-soft" : ""}`}
                      style={{ backgroundColor: historyDiff ? undefined : "var(--surface-2)" }}
                    >
                      {t("history.diff")}
                    </button>
                  )}
                </div>
                <div
                  className="max-h-64 overflow-y-auto rounded-xl border p-3"
                  style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                >
                  {historyPreview.content == null ? (
                    <p className="text-xs leading-relaxed" style={{ color: "var(--muted)" }}>
                      {t("history.redacted")}
                    </p>
                  ) : historyDiff ? (
                    <div className="font-mono text-[11px] leading-relaxed">
                      {lineDiff(historyPreview.content, detail?.content_md ?? "").map((row, idx) => (
                        <div
                          key={idx}
                          className="whitespace-pre-wrap px-1"
                          style={{
                            backgroundColor:
                              row.type === "add"
                                ? "rgba(52, 211, 153, 0.14)"
                                : row.type === "del"
                                  ? "rgba(248, 113, 113, 0.14)"
                                  : undefined,
                            color:
                              row.type === "add" ? "#34d399" : row.type === "del" ? "#f87171" : "var(--muted)",
                          }}
                        >
                          {`${row.type === "add" ? "+ " : row.type === "del" ? "- " : "  "}${row.text}`}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <MarkdownView
                      content={historyPreview.content}
                      onWikiClick={handleWikiClick}
                      onImageClick={(src, alt) => setLightbox({ src, alt })}
                      externalImageLabel={t("image.loadExternal")}
                    />
                  )}
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                  {demoMode && (
                    <p className="m-0 mr-auto text-[11px]" style={{ color: "var(--muted)" }}>
                      {t("note.editDemoNote")}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={historyBusy || demoMode || historyPreview.content == null || historyPreview.version === historyCurrent}
                    onClick={() => void restoreVersion()}
                    className="stitch-btn h-9 gap-1.5 px-3 text-xs font-semibold text-white disabled:opacity-45"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    <RotateCcw className="size-3.5" /> {t("history.restore")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Import Modal */}
      {importOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setImportOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">{t("import.title")}</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setImportOpen(false)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            <input
              type="file"
              multiple
              accept=".md,.txt"
              onChange={(e) => void handleImportFiles(e.target.files)}
              className="w-full text-xs"
            />
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div
          role="status"
          className="pointer-events-none fixed bottom-4 left-1/2 z-[60] w-max max-w-[92vw] -translate-x-1/2 truncate rounded-full border px-4 py-2 text-xs shadow-lg"
          style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)", color: "var(--text)" }}
        >
          {toast}
        </div>
      )}

      {/* Agent Stats Modal */}
      {statsOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          onClick={() => setStatsOpen(false)}
        >
          <div
            className="w-full max-w-md rounded-2xl border p-5 shadow-xl"
            style={{ backgroundColor: "var(--surface)", borderColor: "var(--border)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold">{t("stats.title")}</h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setStatsOpen(false)}
                className="stitch-btn h-7 w-7 shrink-0 hover:opacity-80"
              >
                <X className="size-4" />
              </button>
            </div>
            <div className="flex flex-col gap-2 text-xs">
              {statsRows.map((r) => (
                <div
                  key={r.agent_id}
                  className="flex justify-between rounded-lg p-2"
                  style={{ backgroundColor: "var(--surface-2)" }}
                >
                  <span>🤖 {r.agent_id}</span>
                  <span className="stitch-tabular">
                    {r.calls} calls · {r.res_bytes} B
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
