import {
  ArrowLeft,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Copy,
  Globe,
  KeyRound,
  LayoutGrid,
  List,
  Menu,
  Palette,
  Paperclip,
  Pencil,
  Search,
  Send,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createTranslator, LOCALE_OPTIONS, type Locale } from "./i18n";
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
}

interface MemoDetail {
  id: string;
  title: string;
  content_md: string;
  version: number;
  last_actor: string;
  updated_at: string;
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
  const [uploading, setUploading] = useState(false);
  const [attachState, setAttachState] = useState("");

  // Mobile drawer swipe state (zero flash on close)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const swipeRef = useRef<{ x: number; y: number; active: boolean | null }>({ x: 0, y: 0, active: null });
  const detailReqRef = useRef(0);

  // Outline resizer on desktop
  const [outlineWidth, setOutlineWidth] = useState<number>(() => Number(localStorage.getItem("sn2.outlineW")) || 240);
  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // AI Insight, Wikilink preview, Delete confirm, Stats & Import modals
  const [insightMd, setInsightMd] = useState("");
  const [insightLoading, setInsightLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [wikiPreview, setWikiPreview] = useState<{ title: string; summary: string } | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [statsRows, setStatsRows] = useState<Array<{ agent_id: string; calls: number; res_bytes: number }>>([]);
  const [importOpen, setImportOpen] = useState(false);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("sn2.theme", theme);
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale;
    localStorage.setItem("sn2.locale", locale);
  }, [locale]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setDeleteOpen(false);
      setWikiPreview(null);
      setImportOpen(false);
      setStatsOpen(false);
      setThemeMenuOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const authHeaders = () => ({
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "Content-Type": "application/json",
  });

  const loadList = async (q = search) => {
    setListLoading(true);
    try {
      const res = await fetch(`/api/v1/query?q=${encodeURIComponent(q)}&limit=40`, { headers: authHeaders() });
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
    } catch {
      setListError("error");
    } finally {
      setListLoading(false);
    }
  };

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await fetch(`/api/v1/query?limit=40&cursor=${encodeURIComponent(nextCursor)}`, {
        headers: authHeaders(),
      });
      if (!res.ok) {
        setListError("error");
        return;
      }
      const data = await res.json();
      const page = (data.items ?? []) as MemoSummary[];
      setItems((prev) => {
        const seen = new Set(prev.map((i) => i.id));
        const merged = [...prev, ...page.filter((i) => !seen.has(i.id))];
        setAllItems(merged);
        return merged;
      });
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
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!token) {
      // No credential: stop the skeleton instead of spinning forever.
      setListLoading(false);
      return;
    }
    void loadList("");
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
    setSelectedId(id);
    setEditing(false);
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
        body: JSON.stringify({ expected_version: detail.version, content_md: editDraft }),
      });
      if (res.ok) {
        setEditing(false);
        await openDetail(detail.id);
        await loadList(search);
      } else if (res.status === 409) {
        // Optimistic lock lost: someone edited this note first. Keep the draft and say so.
        setEditError(t("note.editConflict"));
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
    try {
      const res = await fetch(`/api/v1/pages/${detail.id}`, { headers: authHeaders() });
      // M3: only clear the conflict state when the reload actually succeeded — otherwise the
      // user would keep the stale draft with no warning and silently overwrite the newer note.
      if (!res.ok) return;
      const fresh = (await res.json()) as MemoDetail;
      setDetail(fresh);
      setEditDraft(fresh.content_md ?? "");
      setEditError(null);
      setEditing(true);
    } catch {
      // Network failure: leave the banner and the draft untouched.
    }
  };

  const applySearch = (q: string) => {
    setSearch(q);
    setTagFilter(null);
    void loadList(q);
  };

  const clearSearch = () => {
    setSearch("");
    setSearchText("");
    setTagFilter(null);
    void loadList("");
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
    setTagFilter((prev) => (prev === tag ? null : tag));
  };

  const handleCreate = async () => {
    if (submitting || !draft.trim()) return;
    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/ingest", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ content: draft }),
      });
      if (res.ok) {
        setDraft("");
        await loadList(search);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const attachDisabledReason = demoMode
    ? t("attach.disabledDemo")
    : !blobEnabled
      ? t("attach.disabledNoBlob")
      : "";

  const uploadFile = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file || uploading) return;
    if (attachDisabledReason) {
      setAttachState(attachDisabledReason);
      window.setTimeout(() => setAttachState(""), 4200);
      if (fileRef.current) fileRef.current.value = "";
      return;
    }
    setUploading(true);
    setAttachState(t("attach.uploading"));
    try {
      const form = new FormData();
      form.set("file", file);
      const res = await fetch("/api/v1/files", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: form,
      });
      if (!res.ok) throw new Error(await res.text());
      const j = (await res.json()) as { url: string; content_type: string };
      const safeName = file.name.replace(/[[\]]/g, "");
      const markdown = /^image\//.test(j.content_type)
        ? `![${safeName}](${j.url})`
        : `[${safeName}](${j.url})`;
      setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n${markdown}` : markdown));
      setAttachState(t("attach.done"));
    } catch {
      setAttachState(t("attach.failed"));
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
      window.setTimeout(() => setAttachState(""), 4200);
    }
  };

  const handleDelete = async () => {
    if (!detail) return;
    const res = await fetch(`/api/v1/pages/${detail.id}`, { method: "DELETE", headers: authHeaders() });
    if (res.ok) {
      setDeleteOpen(false);
      closeDetail();
      await loadList(search);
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
      }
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

  const headings = headingsOf(detail?.content_md ?? "");

  const statsSource = allItems.length > 0 ? allItems : items;

  const allTags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of statsSource) {
      for (const tag of tagsOf(item)) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag]) => tag);
  }, [statsSource]);

  const agentCount = useMemo(() => new Set(statsSource.map((i) => i.last_actor)).size, [statsSource]);

  const visibleItems = tagFilter ? items.filter((i) => tagsOf(i).includes(tagFilter)) : items;

  const sidebar = (onClose?: () => void) => (
    <>
      <div className="mb-2 flex items-center gap-2 px-2">
        <img src="/logo.png" alt="" width={24} height={24} className="size-6 shrink-0 rounded-md" />
        <span className="text-[13px] font-bold tracking-wide">{t("app.title")}</span>
      </div>
      <div className="relative mb-3 flex items-center justify-between gap-2 px-1">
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
            </div>
          </>
        )}
      </div>

      {/* 3-column stats summary */}
      <div
        className="mb-3 grid grid-cols-3 overflow-hidden rounded-xl border"
        style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
      >
        {[
          { value: workspaceTotal ?? totalNotes, label: t("stats.notes") },
          { value: agentCount, label: t("stats.agents") },
          { value: allTags.length, label: t("stats.tags") },
        ].map((stat, idx) => (
          <div
            key={stat.label}
            className="flex flex-col items-center justify-center gap-0.5 px-1 py-3"
            style={idx > 0 ? { borderLeft: "1px solid var(--border)" } : undefined}
          >
            <span className="stitch-tabular text-[19px] font-bold leading-none">{stat.value}</span>
            <span className="text-xs" style={{ color: "var(--muted)" }}>
              {stat.label}
            </span>
          </div>
        ))}
      </div>

      <nav className="flex flex-col gap-0.5 text-[13.5px]">
        <button
          type="button"
          onClick={() => {
            clearSearch();
            if (selectedId) closeDetail();
            onClose?.();
          }}
          className={`flex h-10 items-center gap-3 rounded-lg px-3 text-left font-medium ${
            !selectedId ? "stitch-accent-soft" : "hover:opacity-80"
          }`}
        >
          <LayoutGrid className="size-[17px]" /> {t("nav.notes")}
        </button>
        <button
          type="button"
          onClick={() => {
            onClose?.();
            void openStats();
          }}
          className="flex h-10 items-center gap-3 rounded-lg px-3 text-left font-medium hover:opacity-80"
        >
          <BarChart3 className="size-[17px]" /> {t("nav.stats")}
        </button>
      </nav>

      {/* Tag filter section */}
      <div className="mt-4 flex min-h-0 flex-col">
        <div className="mb-1 px-1 text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--muted)" }}>
          {t("sidebar.tagSection")}
        </div>
        <div className="flex max-h-52 flex-col gap-1 overflow-y-auto pr-0.5">
          <button
            type="button"
            aria-pressed={tagFilter === null}
            onClick={() => setTagFilter(null)}
            className={`flex min-h-[36px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] ${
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
              className={`flex min-h-[36px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] ${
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
    </>
  );

  return (
    <div className="flex h-dvh w-full overflow-hidden">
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
          {!selectedId ? (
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

              {/* Applied filter chip */}
              {(search || tagFilter) && (
                <div className="flex items-center gap-2 text-[12px]" style={{ color: "var(--muted)" }}>
                  <span
                    className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1"
                    style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)" }}
                  >
                    {tagFilter ? `#${tagFilter}` : `“${search}”`} · {visibleItems.length}
                    {t("search.results")}
                    <button
                      type="button"
                      aria-label={t("search.clear")}
                      onClick={clearSearch}
                      className="hover:opacity-80"
                    >
                      <X className="size-3.5" />
                    </button>
                  </span>
                </div>
              )}

              {/* Composer */}
              <div className="stitch-card p-3.5">
                <textarea
                  rows={3}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={t("composer.placeholder")}
                  className="w-full resize-none bg-transparent text-[14px] leading-relaxed outline-none"
                />
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => fileRef.current?.click()}
                      disabled={uploading || Boolean(attachDisabledReason)}
                      title={attachDisabledReason || t("attach.add")}
                      aria-label={t("attach.add")}
                      className="stitch-btn h-9 w-9 hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      <Paperclip className="size-[17px]" />
                    </button>
                    <input
                      ref={fileRef}
                      type="file"
                      className="hidden"
                      onChange={(e) => void uploadFile(e.target.files)}
                    />
                    {attachState ? (
                      <span
                        className="truncate text-xs"
                        style={{ color: attachState === t("attach.failed") ? "#f87171" : "var(--muted)" }}
                      >
                        {attachState}
                      </span>
                    ) : (
                      attachDisabledReason && (
                        <span className="hidden truncate text-xs sm:inline" style={{ color: "var(--muted)" }}>
                          {attachDisabledReason}
                        </span>
                      )
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={submitting || !draft.trim()}
                    onClick={handleCreate}
                    aria-label={t("composer.submit")}
                    className="stitch-btn h-9 w-9 shrink-0 rounded-full text-white disabled:opacity-40"
                    style={{ backgroundColor: "var(--accent)" }}
                  >
                    <Send className="size-[17px]" />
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
                          className="mb-2 flex items-center justify-between gap-2 text-xs"
                          style={{ color: "var(--muted)" }}
                        >
                          <time className="stitch-tabular shrink-0" dateTime={item.updated_at}>
                            {formatStamp(item.updated_at, locale)}
                          </time>
                          <span className="truncate">
                            🤖 {item.last_actor} · v{item.version}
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
                {!search && !tagFilter && nextCursor && (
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
                  className="mb-4 flex items-center justify-between gap-2 border-b pb-3"
                  style={{ borderColor: "var(--border)" }}
                >
                  <span className="truncate text-xs" style={{ color: "var(--muted)" }}>
                    🤖 {detail.last_actor} · v{detail.version}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        void navigator.clipboard.writeText(detail.content_md);
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                      }}
                      aria-label={copied ? t("note.copied") : t("note.copy")}
                      title={copied ? t("note.copied") : t("note.copy")}
                      className="stitch-btn h-9 w-9 justify-center p-0"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      {copied ? <Check className="size-4 text-emerald-400" /> : <Copy className="size-4" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setEditDraft(detail.content_md);
                        setEditError(null);
                        setEditing((v) => !v);
                      }}
                      disabled={demoMode}
                      aria-label={t("note.edit")}
                      title={demoMode ? t("note.editDemoNote") : t("note.edit")}
                      className="stitch-btn h-9 w-9 justify-center p-0 disabled:cursor-not-allowed disabled:opacity-45"
                      style={{ backgroundColor: "var(--surface-2)" }}
                    >
                      <Pencil className="size-4" />
                    </button>
                    <button
                      type="button"
                      onClick={handleInsight}
                      disabled={demoMode || insightLoading}
                      aria-label={t("note.insightRun")}
                      title={demoMode ? t("note.insightDemoNote") : t("note.insightRun")}
                      className="stitch-btn h-9 w-9 justify-center p-0 text-white disabled:opacity-50"
                      style={{ backgroundColor: "var(--accent)" }}
                    >
                      <Sparkles className="size-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteOpen(true)}
                      disabled={demoMode}
                      aria-label={t("note.delete")}
                      title={demoMode ? t("note.deleteDemoNote") : t("note.delete")}
                      className="stitch-btn h-9 w-9 justify-center p-0 text-red-500 disabled:cursor-not-allowed disabled:opacity-45"
                      style={{ backgroundColor: "var(--surface-2)" }}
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
                    <MarkdownView content={insightMd} onWikiClick={handleWikiClick} />
                  </div>
                )}

                {editing ? (
                  <div className="flex flex-col gap-3">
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
                    <textarea
                      rows={16}
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      className="w-full rounded-xl border p-3 font-mono text-[13px] leading-relaxed outline-none"
                      style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
                    />
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setEditing(false);
                          setEditError(null);
                        }}
                        className="stitch-btn h-9 px-3 text-xs"
                        style={{ backgroundColor: "var(--surface-2)" }}
                      >
                        {t("note.cancel")}
                      </button>
                      <button
                        type="button"
                        disabled={editSaving || !editDraft.trim()}
                        onClick={() => void handleSaveEdit()}
                        className="stitch-btn h-9 px-4 text-xs text-white disabled:opacity-45"
                        style={{ backgroundColor: "var(--accent)" }}
                      >
                        {t("note.editSave")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <MarkdownView content={detail.content_md} onWikiClick={handleWikiClick} />
                )}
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
