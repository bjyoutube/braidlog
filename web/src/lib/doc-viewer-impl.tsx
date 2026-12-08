import { FileViewer } from "@file-viewer/react";
import type { FileViewerHandle, ViewerOptions, ViewerState } from "@file-viewer/react";
import { useMemo, useRef, useState } from "react";
import hangulWorkerUrl from "@file-viewer/renderer-hangul/worker/hangul.worker.js?url";
import { configuredFileViewerRenderers } from "virtual:file-viewer-renderers";
import { isPreviewableDocument } from "./doc-kinds";

/**
 * C1: in-browser document preview for note attachments — PDF, Word, Excel, and Hangul
 * HWP/HWPX — ported from the Supernote v1 codebase.
 *
 * Everything renders in the browser; no file leaves for a conversion service. Only
 * `@file-viewer/*` (Apache-2.0) and its MIT dependencies are used — the AGPL packages
 * (`cad-viewer`, `dwf-viewer`) are deliberately not installed and not imported.
 *
 * This module is the lazy chunk: `App` reaches it through `React.lazy`, so a reader who never
 * opens an attachment never downloads the office renderers.
 */

/** Is this URL a document the viewer can open more usefully than a raw download? */
export { isPreviewableDocument };

function resolvedTheme(): "light" | "dark" {
  if (typeof document === "undefined") return "light";
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
  const hex = /^#([0-9a-f]{6})$/i.exec(raw);
  if (!hex) return "light";
  const n = parseInt(hex[1], 16);
  const luminance = 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255);
  return luminance < 128 ? "dark" : "light";
}

/** One options object for every surface, so a note attachment and the test page look alike. */
export function documentViewerOptions(theme: "light" | "dark", locale: string): ViewerOptions {
  return {
    locale,
    theme,
    rendererMode: "replace",
    renderers: configuredFileViewerRenderers as unknown as ViewerOptions["renderers"],
    toolbar: true,
    search: true,
    zoomGestures: true,
    styleIsolation: "shadow",
    ui: { density: "compact" },
    // The Hangul renderer resolves its worker from a fixed path the Vite plugin does not copy
    // (the package ships no capability manifest), so the bundled worker URL is passed directly.
    hangul: { workerUrl: hangulWorkerUrl },
  };
}

export function DocViewerDialog({
  open,
  url,
  name,
  locale,
  labels,
  onClose,
}: {
  open: boolean;
  url: string;
  name: string;
  locale: string;
  labels: { loading: string; failed: string; download: string; close: string };
  onClose: () => void;
}) {
  const viewerRef = useRef<FileViewerHandle | null>(null);
  const [state, setState] = useState<ViewerState | null>(null);
  const [ready, setReady] = useState(false);
  const theme = useMemo(() => resolvedTheme(), [open]);
  const options = useMemo(() => documentViewerOptions(theme, locale), [theme, locale]);

  if (!open) return null;
  const failed = Boolean(state?.error) && !ready;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={name}
      className="fixed inset-0 z-[70] flex flex-col bg-black/60 p-0 backdrop-blur-sm sm:p-4"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="flex min-h-0 flex-1 flex-col overflow-hidden border-0 sm:rounded-2xl sm:border"
        style={{ backgroundColor: "var(--bg)", borderColor: "var(--border)" }}
      >
        <header
          className="flex h-12 shrink-0 items-center gap-2 border-b px-3"
          style={{ borderColor: "var(--border)" }}
        >
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold">{name}</span>
          <a
            href={url}
            download
            aria-label={labels.download}
            className="stitch-btn h-8 px-2.5 text-[11px]"
            style={{ backgroundColor: "var(--surface-2)" }}
          >
            {labels.download}
          </a>
          <button type="button" aria-label={labels.close} onClick={onClose} className="stitch-btn h-8 w-8 hover:opacity-80">
            ✕
          </button>
        </header>
        <div className="relative min-h-0 flex-1">
          {!ready && !failed && (
            <p className="absolute inset-0 flex items-center justify-center text-xs" style={{ color: "var(--muted)" }}>
              {labels.loading}
            </p>
          )}
          {failed && (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center text-sm" style={{ color: "var(--muted)" }}>
              <p>{labels.failed}</p>
              <a href={url} download className="stitch-btn h-8 px-3 text-xs" style={{ backgroundColor: "var(--surface-2)" }}>
                {labels.download}
              </a>
            </div>
          )}
          <div className={failed ? "invisible size-full" : "size-full"}>
            <FileViewer
              ref={viewerRef}
              className="size-full [&>div]:size-full"
              filename={name}
              url={url}
              options={options}
              onStateChange={(next: ViewerState) => {
                setState(next);
                if (next.ready) setReady(true);
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export default DocViewerDialog;
