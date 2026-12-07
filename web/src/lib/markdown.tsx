import type { ReactNode } from "react";
import { isSafeUrl as isSafeMarkdownUrl } from "./safe-url";

type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "quote"; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "image"; alt: string; src: string }
  | { type: "hr" }
  | { type: "spacer" };

function splitRow(line: string): string[] {
  return line
    .replace(/^\s*\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

/** Group lines into block-level elements (fences, tables, lists, headings). */
function parseBlocks(content: string): Block[] {
  const lines = content.split(/\r?\n/);
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line) {
      if (blocks[blocks.length - 1]?.type !== "spacer") blocks.push({ type: "spacer" });
      i++;
      continue;
    }

    const fence = /^(```|~~~)\s*([\w-]*)/.exec(line);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^(```|~~~)/.test(lines[i].trim())) {
        code.push(lines[i]);
        i++;
      }
      i++; // closing fence
      blocks.push({ type: "code", lang: fence[2] ?? "", code: code.join("\n") });
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, text: heading[2].trim() });
      i++;
      continue;
    }

    if (/^\|.*\|$/.test(line) && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
      const header = splitRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        rows.push(splitRow(lines[i].trim()));
        i++;
      }
      blocks.push({ type: "table", header, rows });
      continue;
    }

    if (/^>\s?/.test(line)) {
      const parts: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        parts.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", text: parts.join(" ") });
      continue;
    }

    if (/^([-*+])\s+/.test(line) || /^\d+\.\s+/.test(line)) {
      const ordered = /^\d+\.\s+/.test(line);
      const items: string[] = [];
      const re = ordered ? /^\d+\.\s+/ : /^[-*+]\s+/;
      while (i < lines.length && re.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(re, ""));
        i++;
      }
      blocks.push({ type: "list", ordered, items });
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }

    const image = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(line);
    if (image) {
      blocks.push({ type: "image", alt: image[1], src: image[2] });
      i++;
      continue;
    }

    blocks.push({ type: "paragraph", text: line });
    i++;
  }
  return blocks;
}

/**
 * M5: only http(s) (and mailto for links) or same-origin relative targets may become live URLs.
 * `javascript:`, `data:`, `vbscript:` and friends render as plain text instead.
 */
function isSafeUrl(raw: string, opts?: { mailto?: boolean }): boolean {
  return isSafeMarkdownUrl(raw, opts);
}

function renderInline(
  text: string,
  onWikiClick?: (title: string) => void,
  keyPrefix = "i",
): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /(\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let key = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) parts.push(text.slice(last, idx));
    const tok = m[0];
    const k = `${keyPrefix}-${key++}`;
    if (tok.startsWith("[[") && tok.endsWith("]]")) {
      const target = tok.slice(2, -2).trim();
      parts.push(
        <button
          key={k}
          type="button"
          onClick={() => onWikiClick?.(target)}
          className="rounded px-1 font-medium underline decoration-dotted underline-offset-2"
          style={{ color: "var(--accent)", backgroundColor: "var(--surface-2)" }}
        >
          [[{target}]]
        </button>,
      );
    } else if (tok.startsWith("![") && tok.endsWith(")")) {
      const mm = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(tok);
      if (mm) {
        if (isSafeUrl(mm[2])) {
          parts.push(
            <img
              key={k}
              src={mm[2]}
              alt={mm[1]}
              loading="lazy"
              className="my-1 inline-block max-h-64 max-w-full rounded-lg border"
              style={{ borderColor: "var(--border)" }}
            />,
          );
        } else {
          // Unsafe image target: show what was written, without fetching or executing it.
          parts.push(
            <span key={k} className="text-xs" style={{ color: "var(--muted)" }}>
              {mm[1] || mm[2]}
            </span>,
          );
        }
      }
    } else if (tok.startsWith("[") && tok.endsWith(")")) {
      const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (mm) {
        if (isSafeUrl(mm[2], { mailto: true })) {
          parts.push(
            <a
              key={k}
              href={mm[2]}
              target="_blank"
              rel="noreferrer noopener"
              className="font-medium underline underline-offset-2"
              style={{ color: "var(--accent)" }}
            >
              {mm[1]}
            </a>,
          );
        } else {
          parts.push(
            <span key={k} className="underline decoration-dotted underline-offset-2" style={{ color: "var(--muted)" }}>
              {mm[1]}
            </span>,
          );
        }
      }
    } else if (tok.startsWith("**") && tok.endsWith("**")) {
      parts.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith("`") && tok.endsWith("`")) {
      parts.push(
        <code
          key={k}
          className="rounded px-1 py-0.5 text-[12px]"
          style={{ backgroundColor: "var(--surface-2)" }}
        >
          {tok.slice(1, -1)}
        </code>,
      );
    }
    last = idx + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function MarkdownView({
  content,
  onWikiClick,
}: {
  content: string;
  onWikiClick?: (title: string) => void;
}) {
  const blocks = parseBlocks(content);
  return (
    <div className="flex flex-col gap-1.5 break-words text-sm leading-relaxed">
      {blocks.map((block, i) => {
        switch (block.type) {
          case "heading": {
            const inline = renderInline(block.text, onWikiClick, `h${i}`);
            if (block.level === 1) {
              return (
                <h1 key={i} className="mt-1 text-xl font-bold">
                  {inline}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={i} className="mt-3 text-lg font-bold">
                  {inline}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={i} className="mt-2 text-base font-semibold">
                  {inline}
                </h3>
              );
            }
            return (
              <h4 key={i} className="mt-2 text-sm font-semibold">
                {inline}
              </h4>
            );
          }
          case "paragraph":
            return <p key={i}>{renderInline(block.text, onWikiClick, `p${i}`)}</p>;
          case "list":
            return block.ordered ? (
              <ol key={i} className="ml-5 flex list-decimal flex-col gap-1">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item, onWikiClick, `o${i}-${j}`)}</li>
                ))}
              </ol>
            ) : (
              <ul key={i} className="ml-1 flex flex-col gap-1">
                {block.items.map((item, j) => (
                  <li key={j} className="flex gap-2">
                    <span style={{ color: "var(--accent)" }}>•</span>
                    <span className="min-w-0">{renderInline(item, onWikiClick, `u${i}-${j}`)}</span>
                  </li>
                ))}
              </ul>
            );
          case "quote":
            return (
              <blockquote
                key={i}
                className="border-l-2 pl-3 text-[13px] italic"
                style={{ borderColor: "var(--accent)", color: "var(--muted)" }}
              >
                {renderInline(block.text, onWikiClick, `q${i}`)}
              </blockquote>
            );
          case "code":
            return (
              <pre
                key={i}
                className="stitch-font-mono overflow-x-auto rounded-lg border p-3 text-[12px] leading-relaxed"
                style={{ backgroundColor: "var(--surface-2)", borderColor: "var(--border)" }}
              >
                <code>{block.code}</code>
              </pre>
            );
          case "table":
            return (
              <div key={i} className="my-1 overflow-x-auto rounded-lg border" style={{ borderColor: "var(--border)" }}>
                <table className="w-full border-collapse text-left text-[12.5px]">
                  <thead style={{ backgroundColor: "var(--surface-2)" }}>
                    <tr>
                      {block.header.map((cell, j) => (
                        <th key={j} className="whitespace-nowrap border-b px-2.5 py-1.5 font-semibold" style={{ borderColor: "var(--border)" }}>
                          {renderInline(cell, onWikiClick, `th${i}-${j}`)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td key={c} className="border-b px-2.5 py-1.5 align-top" style={{ borderColor: "var(--border)" }}>
                            {renderInline(cell, onWikiClick, `td${i}-${r}-${c}`)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "image":
            return isSafeUrl(block.src) ? (
              <img
                key={i}
                src={block.src}
                alt={block.alt}
                loading="lazy"
                className="max-h-[420px] max-w-full self-start rounded-lg border"
                style={{ borderColor: "var(--border)" }}
              />
            ) : (
              <p key={i} className="text-xs" style={{ color: "var(--muted)" }}>
                {block.alt || block.src}
              </p>
            );
          case "hr":
            return <hr key={i} className="my-2" style={{ borderColor: "var(--border)" }} />;
          default:
            return <div key={i} className="h-1" />;
        }
      })}
    </div>
  );
}
