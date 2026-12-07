export interface BlockItem {
  id: string;
  type: "h1" | "h2" | "h3" | "bullet" | "callout" | "p" | "code" | "table" | "list";
  text: string;
  /**
   * Exact source of an untouched block. Headings/callouts keep their marker,
   * code/table/list keep every line and indent — so re-serializing a parsed
   * document is byte-identical. Cleared when a block is edited via PATCH.
   */
  raw?: string;
  /** Exact separator that followed this block in the source (newlines only). */
  sep?: string;
}

export function stripFrontmatter(md: string): string {
  return md.replace(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, "").trim();
}

export function extractTitle(md: string): string {
  const clean = stripFrontmatter(md);
  for (const line of clean.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#{1,6}\s+/, "").slice(0, 120);
  }
  return "Untitled";
}

export function extractSummaryL0(md: string, maxChars = 200): string {
  const clean = stripFrontmatter(md)
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_>#-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.slice(0, maxChars);
}

export function extractHeadingsL1(md: string): Array<{ level: number; text: string }> {
  const out: Array<{ level: number; text: string }> = [];
  let inFence = false;
  for (const line of stripFrontmatter(md).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (m) {
      out.push({ level: m[1].length, text: m[2].trim() });
    }
  }
  return out;
}

export function extractTags(md: string): string[] {
  const tags = new Set<string>();
  const re = /(?:^|\s)#([A-Za-z0-9_\-가-힣]+)/g;
  for (const m of md.matchAll(re)) {
    if (m[1]) tags.add(m[1]);
  }
  return [...tags];
}

/**
 * Read `tags:` out of a YAML frontmatter block so an Obsidian round trip keeps tags.
 * Handles `tags: [a, b]`, `tags: a, b` and a YAML list (`tags:` followed by `- a` lines).
 */
export function extractFrontmatterTags(md: string): string[] {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
  if (!block) return [];
  const clean = (raw: string) => raw.trim().replace(/^["']|["']$/g, "").replace(/^#/, "").trim();
  const out: string[] = [];
  let inList = false;
  for (const line of block[1].split(/\r?\n/)) {
    const flow = /^\s*tags?\s*:\s*\[(.*?)\]\s*$/.exec(line);
    if (flow) {
      out.push(...flow[1].split(",").map(clean).filter(Boolean));
      inList = false;
      continue;
    }
    const inline = /^\s*tags?\s*:\s*(\S.*)$/.exec(line);
    if (inline) {
      out.push(...inline[1].split(",").map(clean).filter(Boolean));
      inList = true;
      continue;
    }
    if (/^\s*tags?\s*:\s*$/.test(line)) {
      inList = true;
      continue;
    }
    if (inList) {
      const item = /^\s*-\s+(.+)$/.exec(line);
      if (item) {
        const value = clean(item[1]);
        if (value) out.push(value);
        continue;
      }
      if (/^\S/.test(line)) inList = false;
    }
  }
  return [...new Set(out)];
}

export function markdownToBlocks(md: string): BlockItem[] {
  const lines = md.split("\n");
  const blocks: BlockItem[] = [];
  const isBlank = (line: string) => line.trim() === "";
  const fenceOpen = /^\s*(```|~~~)/;
  const isTableRow = /^\s*\|/;
  const listItem = /^(\s*)([-*+]|\d+[.)])\s+/;

  let idx = 0;
  let i = 0;
  while (i < lines.length) {
    if (isBlank(lines[i])) {
      i++;
      continue;
    }
    const start = i;
    let type: BlockItem["type"];
    let end = i + 1;

    const fence = fenceOpen.exec(lines[i]);
    if (fence) {
      // A fenced code block is one block: internal newlines and indentation stay verbatim.
      const marker = fence[1];
      const close = new RegExp(`^\\s*${marker === "```" ? "```" : "~~~"}\\s*$`);
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j])) j++;
      end = Math.min(j + 1, lines.length);
      type = "code";
    } else if (isTableRow.test(lines[i])) {
      // Consecutive table rows (header, separator, body) are one block.
      let j = i + 1;
      while (j < lines.length && isTableRow.test(lines[j])) j++;
      end = j;
      type = "table";
    } else if (listItem.test(lines[i])) {
      // Consecutive items, nested sub-items and indented continuation lines are one block.
      let j = i + 1;
      while (j < lines.length && (listItem.test(lines[j]) || (lines[j].trim() !== "" && /^\s+/.test(lines[j])))) j++;
      end = j;
      const marker = listItem.exec(lines[i])?.[2] ?? "-";
      const single = end - start === 1;
      type = single && /^[-*+]$/.test(marker) ? "bullet" : "list";
    } else if (lines[i].startsWith("### ")) {
      type = "h3";
    } else if (lines[i].startsWith("## ")) {
      type = "h2";
    } else if (lines[i].startsWith("# ")) {
      type = "h1";
    } else if (lines[i].startsWith("> ")) {
      type = "callout";
    } else {
      type = "p";
    }

    const rawLines = lines.slice(start, end);
    const raw = rawLines.join("\n");
    const firstLine = rawLines[0];
    let text: string;
    if (type === "h1") text = firstLine.slice(2);
    else if (type === "h2") text = firstLine.slice(3);
    else if (type === "h3") text = firstLine.slice(4);
    else if (type === "callout") text = firstLine.slice(2);
    else if (type === "bullet") text = firstLine.replace(/^\s*[-*+]\s+/, "");
    else text = raw;

    // Separator = the blank lines after this block, plus the newline that ends its last line.
    let k = end;
    while (k < lines.length && isBlank(lines[k])) k++;
    const blanks = k - end;
    const isLast = k >= lines.length;
    const sep = "\n".repeat(blanks + (isLast ? 0 : 1));

    blocks.push({ id: `b${idx++}`, type, text, raw, sep });
    i = k;
  }
  return blocks;
}

/** Wire shape: `raw`/`sep` are internal round-trip metadata, never sent to clients. */
export function publicBlocks(blocks: BlockItem[]): BlockItem[] {
  return blocks.map(({ id, type, text }) => ({ id, type, text }));
}

function renderBlock(block: BlockItem): string {
  if (typeof block.raw === "string") return block.raw;
  switch (block.type) {
    case "h1":
      return `# ${block.text}`;
    case "h2":
      return `## ${block.text}`;
    case "h3":
      return `### ${block.text}`;
    case "callout":
      return `> ${block.text}`;
    case "bullet":
      return `- ${block.text}`;
    case "code":
    case "table":
    case "list":
      return block.text;
    default:
      return block.text;
  }
}

export function blocksToMarkdown(blocks: BlockItem[]): string {
  return blocks
    .map((block, index) => {
      const last = index === blocks.length - 1;
      let sep = block.sep ?? (last ? "" : "\n\n");
      // A block inserted mid-document may arrive without its own trailing newline.
      if (!last && sep === "") sep = "\n\n";
      return renderBlock(block) + sep;
    })
    .join("");
}

export interface BlockDiff {
  changed_blocks: BlockItem[];
  removed_block_ids: string[];
  unchanged_count: number;
}

/**
 * Content key for diff matching. Block ids are positional (`b0`, `b1`, ...), so an
 * insertion at the top used to shift every id and mark the whole note as changed.
 * Matching on the block's own content instead keeps an inserted line local to itself.
 */
function blockKey(block: BlockItem): string {
  return `${block.type}\u0000${block.text}`;
}

/**
 * Longest-common-subsequence match over two key arrays.
 * Returns, for every index of `a`, the index in `b` it was matched with (or -1).
 * `n*m` is bounded: a pathological pair of huge documents degrades to the old
 * positional behaviour instead of allocating a giant table.
 */
function lcsMatch(a: string[], b: string[]): number[] {
  const n = a.length;
  const m = b.length;
  const pair = new Array<number>(n).fill(-1);
  if (n === 0 || m === 0) return pair;
  if (n * m > 4_000_000) {
    for (let i = 0; i < Math.min(n, m); i++) if (a[i] === b[i]) pair[i] = i;
    return pair;
  }
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + (j + 1)] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pair[i] = j;
      i++;
      j++;
    } else if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      i++;
    } else {
      j++;
    }
  }
  return pair;
}

/**
 * Block-granular diff between two markdown revisions, matched by content.
 * A block present in both revisions (same type and text) is unchanged wherever it moved;
 * an unmatched next block is changed and an unmatched previous block is removed.
 * Inserting one line at the top therefore reports one changed block, not all of them.
 */
export function diffBlocks(prevMd: string, nextMd: string): BlockDiff {
  const prev = markdownToBlocks(prevMd);
  const next = markdownToBlocks(nextMd);
  const prevMatch = lcsMatch(prev.map(blockKey), next.map(blockKey));
  const matchedNext = new Set<number>();
  const removed: string[] = [];
  prev.forEach((block, index) => {
    const target = prevMatch[index];
    if (target >= 0) matchedNext.add(target);
    else removed.push(block.id);
  });
  const changed: BlockItem[] = [];
  let unchanged = 0;
  next.forEach((block, index) => {
    if (matchedNext.has(index)) unchanged++;
    else changed.push(block);
  });
  return { changed_blocks: changed, removed_block_ids: removed, unchanged_count: unchanged };
}

export interface LineDiffRow {
  type: "same" | "add" | "del";
  text: string;
}

/**
 * Line diff for the version-history viewer (green additions, red removals).
 * Same content-based matching as `diffBlocks`, one level finer.
 */
export function lineDiff(prevMd: string, nextMd: string, maxRows = 400): LineDiffRow[] {
  const prev = prevMd.replace(/\r\n/g, "\n").split("\n");
  const next = nextMd.replace(/\r\n/g, "\n").split("\n");
  const prevMatch = lcsMatch(prev, next);
  const matchedNext = new Set<number>();
  for (const target of prevMatch) if (target >= 0) matchedNext.add(target);
  const rows: LineDiffRow[] = [];
  let p = 0;
  let n = 0;
  while (p < prev.length && n < next.length) {
    if (prevMatch[p] === n) {
      rows.push({ type: "same", text: prev[p] });
      p++;
      n++;
      continue;
    }
    if (prevMatch[p] < 0) {
      rows.push({ type: "del", text: prev[p] });
      p++;
      continue;
    }
    if (!matchedNext.has(n)) {
      rows.push({ type: "add", text: next[n] });
      n++;
      continue;
    }
    // Both lines matched somewhere, just not to each other: a moved line (red + green).
    rows.push({ type: "del", text: prev[p] });
    p++;
  }
  while (p < prev.length) {
    rows.push({ type: "del", text: prev[p] });
    p++;
  }
  while (n < next.length) {
    rows.push({ type: "add", text: next[n] });
    n++;
  }
  return rows.length > maxRows ? rows.slice(0, maxRows) : rows;
}

/**
 * Rebuild a fenced code block around new inner text. A PATCH that replaces a `code` block
 * sends the code body (with or without its own fences); the original fence marker and
 * language stay, so ` ```ts ` never degrades into a paragraph of backticks.
 */
export function replaceCodeBlockText(originalRaw: string | undefined, nextText: string): string {
  const firstLine = (originalRaw ?? "```").split("\n")[0] ?? "```";
  const marker = firstLine.trim().startsWith("~~~") ? "~~~" : "```";
  const lang = firstLine.replace(/^\s*(?:```|~~~)/, "").trim();
  let body = nextText.replace(/\r\n/g, "\n");
  const fenced = /^\s*(```|~~~)[^\n]*\n([\s\S]*?)\n?\s*(```|~~~)\s*$/.exec(body);
  if (fenced) body = fenced[2];
  return `${marker}${lang}\n${body.replace(/\s+$/, "")}\n${marker}`;
}

/**
 * Normalise a folder path: `/` separated, no leading/trailing slash, no `.` or `..`
 * segments, at most 200 characters. Returns `""` for the workspace root and `null`
 * for a path that must be refused (`..` traversal, control characters, too long).
 */
export function normalizeFolder(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "/") return "";
  if (trimmed.length > 400) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const segments = trimmed
    .replace(/\\/g, "/")
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return "";
  if (segments.some((segment) => segment === ".." || segment.length > 80)) return null;
  const folder = segments.join("/");
  return folder.length > 200 ? null : folder;
}

/** Collect `[[Wikilink]]` targets (supports `[[Title|alias]]` and `[[Title#heading]]`). */
export function extractWikilinks(md: string): string[] {
  const out = new Set<string>();
  const re = /\[\[([^\[\]]{1,240})\]\]/g;
  for (const m of md.matchAll(re)) {
    const target = (m[1] ?? "").split("|")[0].split("#")[0].trim();
    if (target) out.add(target);
  }
  return [...out];
}

export function parseToonPayload(text: string): { content: string; tags?: string[]; actor?: string } {
  // Compact TOON line format: `@actor|tag1,tag2|body` or plain markdown
  const m = /^@([a-zA-Z0-9_-]+)\|([^|]*)\|([\s\S]+)$/.exec(text.trim());
  if (!m) return { content: text };
  const tags = m[2]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return { actor: m[1], tags, content: m[3].trim() };
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Minimal store-mode (uncompressed) ZIP builder for Obsidian vault export. */
export function buildStoreZip(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const enc = new TextEncoder();
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  for (const file of files) {
    const nameBytes = enc.encode(file.name);
    const crc = crc32(file.data);
    const size = file.data.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);

    localChunks.push(local, file.data);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);

    centralChunks.push(central);
    offset += local.length + size;
  }

  const centralSize = centralChunks.reduce((acc, c) => acc + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of [...localChunks, ...centralChunks, eocd]) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
