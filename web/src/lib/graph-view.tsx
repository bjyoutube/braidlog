import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Maximize2, Minus, Plus, RefreshCw } from "lucide-react";
import { layoutGraph, type Point } from "./graph-layout";
import { actorKind } from "./actor";

/**
 * B2: the real graph view.
 *
 * The API has stored `wikilink` and temporal edges for a while; this screen draws them. A note is
 * a node (colour = who last wrote it), a `wikilink` edge is solid, every other relation (the
 * temporal graph written by `POST /graph/sync`) is dashed, and an edge that has already ended is
 * only drawn when the temporal layer is switched on.
 *
 * Canvas rather than SVG: 400 nodes and a few thousand edges stay smooth on a phone, and the
 * layout is computed once per data/size change by the pure `layoutGraph` helper.
 */

interface GraphNode {
  id: string;
  title: string;
  status: string;
  folder: string;
  pinned: number;
  version: number;
  last_actor: string;
  actor_kind?: string;
  updated_at: string;
}

interface GraphEdge {
  id: string;
  src_id: string;
  rel: string;
  dst_id: string;
  cardinality?: string;
  valid_from?: string | null;
  valid_until?: string | null;
  superseded_by?: string | null;
}

interface GraphPayload {
  ok: boolean;
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated?: boolean;
  history?: boolean;
}

type Filter = "all" | "wikilink" | "temporal";

const EDGE_COLORS = { wikilink: "accent", temporal: "muted" } as const;

function cssVar(name: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

export function GraphView({
  token,
  locale,
  labels,
  onOpenNote,
}: {
  token: string;
  locale: string;
  labels: {
    title: string;
    subtitle: string;
    all: string;
    wikilink: string;
    temporal: string;
    empty: string;
    hint: string;
    refresh: string;
    truncated: string;
    history: string;
    loading: string;
    error: string;
  };
  onOpenNote: (id: string) => void;
}) {
  const [data, setData] = useState<GraphPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [history, setHistory] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);
  const [size, setSize] = useState({ width: 800, height: 560 });
  const [view, setView] = useState({ k: 1, x: 0, y: 0 });

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; panX: number; panY: number; moved: boolean } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const params = new URLSearchParams({ limit: "400", edge_limit: "3000" });
      if (history) params.set("history", "1");
      const res = await fetch(`/api/v1/graph?${params.toString()}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        setError(true);
        return;
      }
      const payload = (await res.json()) as GraphPayload;
      setData(payload);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [history, token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      setSize({ width: Math.max(260, Math.floor(rect.width)), height: Math.max(300, Math.floor(rect.height)) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const nodes = data?.nodes ?? [];
  const edges = data?.edges ?? [];
  const degree = useMemo(() => {
    const map = new Map<string, number>();
    for (const edge of edges) {
      map.set(edge.src_id, (map.get(edge.src_id) ?? 0) + 1);
      map.set(edge.dst_id, (map.get(edge.dst_id) ?? 0) + 1);
    }
    return map;
  }, [edges]);

  const visibleEdges = useMemo(
    () =>
      edges.filter((edge) => {
        if (filter === "wikilink" && edge.rel !== "wikilink") return false;
        if (filter === "temporal" && edge.rel === "wikilink") return false;
        return true;
      }),
    [edges, filter],
  );

  const positions = useMemo(() => {
    // Only edges whose both ends are in the node set can place anything.
    const present = new Set(nodes.map((node) => node.id));
    const usable = visibleEdges.filter((edge) => present.has(edge.src_id) && present.has(edge.dst_id));
    return layoutGraph(nodes, usable, size.width, size.height, 150);
  }, [nodes, visibleEdges, size.width, size.height]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.floor(size.width * dpr);
    canvas.height = Math.floor(size.height * dpr);
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const accent = cssVar("--accent", "#4f46e5");
    const border = cssVar("--border", "#e2e8f0");
    const muted = cssVar("--muted", "#64748b");
    const text = cssVar("--text", "#111827");
    const surface = cssVar("--surface", "#ffffff");
    const agentColor = "#0ea5e9";

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);
    ctx.save();
    ctx.translate(view.x, view.y);
    ctx.scale(view.k, view.k);

    const byId = new Map(nodes.map((node) => [node.id, node]));
    for (const edge of visibleEdges) {
      const a = positions.get(edge.src_id);
      const b = positions.get(edge.dst_id);
      if (!a || !b) continue;
      const ended = Boolean(edge.valid_until && Date.parse(edge.valid_until) <= Date.now());
      const highlighted =
        selected === edge.src_id || selected === edge.dst_id || hover === edge.src_id || hover === edge.dst_id;
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      if (edge.rel === "wikilink") {
        ctx.strokeStyle = highlighted ? accent : border;
        ctx.lineWidth = highlighted ? 1.8 : 1.1;
        ctx.setLineDash([]);
      } else {
        ctx.strokeStyle = highlighted ? muted : border;
        ctx.lineWidth = highlighted ? 1.6 : 1;
        ctx.setLineDash(ended ? [2, 4] : [6, 4]);
      }
      ctx.globalAlpha = highlighted ? 0.95 : 0.6;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    for (const node of nodes) {
      const point = positions.get(node.id);
      if (!point) continue;
      const deg = degree.get(node.id) ?? 0;
      // A note with no link is context, not a stop: keep it small and quiet so the linked
      // clusters read first.
      const radius = deg === 0 ? 2.6 : 4.5 + Math.min(7, Math.sqrt(deg) * 2.4);
      const isAgent = actorKind(node.last_actor, node.actor_kind) === "agent";
      const isActive = node.id === selected || node.id === hover;
      ctx.beginPath();
      ctx.arc(point.x, point.y, isActive ? radius + 2 : radius, 0, Math.PI * 2);
      ctx.fillStyle = isAgent ? agentColor : accent;
      ctx.globalAlpha = deg === 0 && !isActive ? 0.32 : 1;
      ctx.fill();
      ctx.globalAlpha = 1;
      if (isActive) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = surface;
        ctx.stroke();
      }
      if (isActive || deg >= 2 || node.pinned) {
        const label = node.title.length > 22 ? `${node.title.slice(0, 21)}…` : node.title;
        ctx.font = "600 11px 'Pretendard Variable', Pretendard, sans-serif";
        ctx.textBaseline = "middle";
        const width = ctx.measureText(label).width;
        // Flip the label to the left of the node when it would run off the canvas.
        const flip = point.x + radius + 6 + width > size.width - 6;
        const lx = flip ? point.x - radius - 6 - width : point.x + radius + 6;
        const ly = Math.min(size.height - 10, Math.max(10, point.y));
        ctx.textAlign = "left";
        ctx.fillStyle = surface;
        ctx.globalAlpha = 0.82;
        ctx.fillRect(lx - 2, ly - 8, width + 4, 16);
        ctx.globalAlpha = 1;
        ctx.fillStyle = node.id === selected ? accent : text;
        ctx.fillText(label, lx, ly);
      }
    }
    ctx.restore();
    void byId;
  }, [nodes, visibleEdges, positions, degree, size.width, size.height, view, selected, hover]);

  const toWorld = (clientX: number, clientY: number): Point => {
    const rect = canvasRef.current?.getBoundingClientRect();
    const x = clientX - (rect?.left ?? 0);
    const y = clientY - (rect?.top ?? 0);
    return { x: (x - view.x) / view.k, y: (y - view.y) / view.k };
  };

  const nodeAt = (clientX: number, clientY: number): GraphNode | null => {
    const world = toWorld(clientX, clientY);
    let best: { node: GraphNode; dist: number } | null = null;
    for (const node of nodes) {
      const point = positions.get(node.id);
      if (!point) continue;
      const dist = Math.hypot(point.x - world.x, point.y - world.y);
      const radius = 10 / Math.max(0.4, view.k);
      if (dist <= radius && (!best || dist < best.dist)) best = { node, dist };
    }
    return best?.node ?? null;
  };

  const counts = locale === "ko" ? { node: "노드", edge: "연결" } : { node: "nodes", edge: "links" };
  const headline = labels.title;

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-3" data-testid="graph-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="flex items-center gap-1.5 text-[15px] font-semibold">
            <span aria-hidden="true">🕸</span> {headline}
          </h2>
          <p className="text-[11.5px]" style={{ color: "var(--muted)" }}>
            {labels.subtitle} · {nodes.length} {counts.node} · {visibleEdges.length} {counts.edge}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {(["all", "wikilink", "temporal"] as const).map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => setFilter(id)}
              aria-pressed={filter === id}
              className={`stitch-btn h-8 px-2.5 text-[11px] ${filter === id ? "stitch-accent-soft" : ""}`}
              style={{ backgroundColor: filter === id ? undefined : "var(--surface-2)" }}
            >
              {id === "all" ? labels.all : id === "wikilink" ? labels.wikilink : labels.temporal}
            </button>
          ))}
          <label
            className="stitch-btn h-8 cursor-pointer gap-1.5 px-2.5 text-[11px]"
            style={{ backgroundColor: "var(--surface-2)" }}
            title={labels.history}
          >
            <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} className="size-3" />
            {labels.history}
          </label>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            aria-label={labels.refresh}
            className="stitch-btn h-8 w-8 hover:opacity-80 disabled:opacity-50"
            style={{ backgroundColor: "var(--surface-2)" }}
          >
            <RefreshCw className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div
        ref={wrapRef}
        className="relative w-full overflow-hidden rounded-2xl border"
        style={{ borderColor: "var(--border)", backgroundColor: "var(--surface)", height: "min(68vh, 620px)" }}
      >
        <canvas
          ref={canvasRef}
          data-testid="graph-canvas"
          className="block size-full touch-none select-none"
          style={{ cursor: dragRef.current ? "grabbing" : hover ? "pointer" : "grab" }}
          onPointerDown={(event) => {
            (event.target as HTMLElement).setPointerCapture?.(event.pointerId);
            dragRef.current = { x: event.clientX, y: event.clientY, panX: view.x, panY: view.y, moved: false };
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (drag) {
              const dx = event.clientX - drag.x;
              const dy = event.clientY - drag.y;
              if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
              setView((prev) => ({ ...prev, x: drag.panX + dx, y: drag.panY + dy }));
              return;
            }
            const node = nodeAt(event.clientX, event.clientY);
            setHover(node?.id ?? null);
          }}
          onPointerUp={(event) => {
            const drag = dragRef.current;
            dragRef.current = null;
            if (!drag || drag.moved) return;
            const node = nodeAt(event.clientX, event.clientY);
            if (node) {
              setSelected(node.id);
              onOpenNote(node.id);
            } else {
              setSelected(null);
            }
          }}
          onPointerLeave={() => {
            dragRef.current = null;
            setHover(null);
          }}
          onWheel={(event) => {
            event.preventDefault();
            const rect = canvasRef.current?.getBoundingClientRect();
            const px = event.clientX - (rect?.left ?? 0);
            const py = event.clientY - (rect?.top ?? 0);
            const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
            setView((prev) => {
              const k = Math.min(4, Math.max(0.3, prev.k * factor));
              const scale = k / prev.k;
              return { k, x: px - (px - prev.x) * scale, y: py - (py - prev.y) * scale };
            });
          }}
        />

        <div className="absolute bottom-2.5 right-2.5 flex flex-col gap-1">
          {[
            { label: "+", action: () => setView((v) => ({ ...v, k: Math.min(4, v.k * 1.2) })), icon: <Plus className="size-3.5" /> },
            { label: "−", action: () => setView((v) => ({ ...v, k: Math.max(0.3, v.k / 1.2) })), icon: <Minus className="size-3.5" /> },
            { label: "reset", action: () => setView({ k: 1, x: 0, y: 0 }), icon: <Maximize2 className="size-3.5" /> },
          ].map((button) => (
            <button
              key={button.label}
              type="button"
              aria-label={button.label}
              onClick={button.action}
              className="stitch-btn h-7 w-7 hover:opacity-80"
              style={{ backgroundColor: "var(--surface-2)" }}
            >
              {button.icon}
            </button>
          ))}
        </div>


        {nodes.length === 0 && !loading && (
          <p className="absolute inset-0 flex items-center justify-center px-6 text-center text-xs" style={{ color: "var(--muted)" }}>
            {labels.empty}
          </p>
        )}
        {error && (
          <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-xs" style={{ color: "var(--muted)" }}>
            {labels.error}
          </p>
        )}
        {loading && (
          <p className="absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-xs" style={{ color: "var(--muted)" }}>
            {labels.loading}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]" style={{ color: "var(--muted)" }}>
        <span className="flex flex-wrap items-center gap-3">
          <span className="flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-full" style={{ backgroundColor: "var(--accent)" }} /> 👤 human
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block size-2 rounded-full" style={{ backgroundColor: "#0ea5e9" }} /> 🤖 agent
          </span>
          <span>{labels.hint}</span>
        </span>
        {data?.truncated && <span style={{ color: "var(--accent)" }}>{labels.truncated}</span>}
      </div>
    </div>
  );
}

export default GraphView;
