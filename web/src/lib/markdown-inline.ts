/**
 * Pure inline-Markdown helpers, kept free of React so the contract tests can exercise them.
 */

export function splitTableRow(line: string): string[] {
  // Cell separators are unescaped pipes only: `a \| b` is one cell whose text is `a | b`.
  const inner = line.replace(/^\s*\|/, "").replace(/\|\s*$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      cell += "|";
      i++;
      continue;
    }
    if (ch === "\\" && inner[i + 1] === "\\") {
      cell += "\\";
      i++;
      continue;
    }
    if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/**
 * Parse one inline link/image token. The URL may contain balanced parentheses
 * (`https://en.wikipedia.org/wiki/Foo_(bar)`), which `[^)]+` used to cut short (audit L6).
 */
export function parseInlineLink(token: string): { image: boolean; label: string; url: string } | null {
  const m = /^(!?)\[([^\]]*)\]\(((?:[^()]|\([^()]*\))*)\)$/.exec(token);
  if (!m) return null;
  return { image: m[1] === "!", label: m[2], url: m[3] };
}

