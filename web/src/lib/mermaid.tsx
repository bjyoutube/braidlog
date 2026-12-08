import { useEffect, useRef, useState } from "react";

/**
 * Mermaid diagrams inside note bodies (C2).
 *
 * ` ```mermaid ` blocks used to render as plain code. The renderer is imported only when a note
 * actually contains a diagram, so the ~1 MB mermaid bundle never reaches a page that has none.
 * `securityLevel: "strict"` keeps mermaid from emitting click handlers or raw HTML from note
 * content, and any parse error falls back to the source text instead of an empty box.
 */
type MermaidApi = {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, text: string) => Promise<{ svg: string }>;
};

let mermaidPromise: Promise<MermaidApi> | null = null;
let mermaidSeq = 0;

async function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").then((mod) => {
      const api = (mod.default ?? mod) as unknown as MermaidApi;
      api.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "neutral",
        fontFamily: "inherit",
        flowchart: { htmlLabels: false, useMaxWidth: true },
        sequence: { useMaxWidth: true },
        gantt: { useMaxWidth: true },
      });
      return api;
    });
  }
  return mermaidPromise;
}

const MAX_DIAGRAM_CHARS = 20_000;

export function MermaidBlock({ code, errorLabel }: { code: string; errorLabel?: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  const idRef = useRef(`braidlog-mermaid-${++mermaidSeq}`);

  useEffect(() => {
    mounted.current = true;
    setSvg(null);
    setFailed(false);
    const source = code.trim();
    if (!source || source.length > MAX_DIAGRAM_CHARS) {
      setFailed(true);
      return () => {
        mounted.current = false;
      };
    }
    void (async () => {
      try {
        const mermaid = await loadMermaid();
        const result = await mermaid.render(`${idRef.current}-${Date.now()}`, source);
        if (mounted.current) setSvg(result.svg);
      } catch {
        if (mounted.current) setFailed(true);
      }
    })();
    return () => {
      mounted.current = false;
    };
  }, [code]);

  if (failed || !svg) {
    return (
      <div className="flex flex-col gap-1">
        {failed && (
          <span className="text-[11px]" style={{ color: "var(--muted)" }}>
            {errorLabel ?? "Diagram could not be rendered"}
          </span>
        )}
        <pre
          className="stitch-font-mono overflow-x-auto rounded-lg border p-3 text-[12px] leading-relaxed"
          style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
        >
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className="mermaid-scroll my-1 rounded-lg border p-2"
      style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
      // Mermaid output is generated SVG with `securityLevel: "strict"` (no scripts, no event
      // handlers); the source text is what the reader already has in the note.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
