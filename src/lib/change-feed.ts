/**
 * Real-time change notifications for Braidlog.
 *
 * Two transports, one event shape:
 *  - **SSE** (`GET /api/v1/events/stream`) is for a client that stays connected. Subscribers live
 *    in the isolate that accepted the connection, and a small ring buffer replays what a
 *    reconnecting client missed (`Last-Event-ID`).
 *  - **Webhooks** are for an agent that cannot hold a connection: a registered URL receives one
 *    signed POST per matching event, so "a note changed" arrives instead of polled
 *    `?since_version=`.
 *
 * The feed never throws into a request: a broken subscriber or an unreachable hook is dropped,
 * never allowed to fail the write that triggered it.
 */

export type ChangeEventType =
  | "note.created"
  | "note.updated"
  | "note.organized"
  | "note.deleted"
  | "note.restored"
  | "note.purged"
  | "note.imported"
  | "comment.created"
  | "webhook.test";

export const CHANGE_EVENT_TYPES: ChangeEventType[] = [
  "note.created",
  "note.updated",
  "note.organized",
  "note.deleted",
  "note.restored",
  "note.purged",
  "note.imported",
  "comment.created",
  "webhook.test",
];

export interface ChangeEvent {
  id: string;
  type: ChangeEventType;
  memo_id: string;
  version: number | null;
  actor: string;
  at: string;
  title?: string;
  data?: Record<string, unknown>;
}

export interface EventFilter {
  types?: Set<string>;
  memoId?: string;
}

export function matchesFilter(event: ChangeEvent, filter: EventFilter): boolean {
  if (filter.types && filter.types.size > 0 && !filter.types.has(event.type)) return false;
  if (filter.memoId && event.memo_id !== filter.memoId) return false;
  return true;
}

/** One SSE frame. `id:` is what a reconnecting client sends back as `Last-Event-ID`. */
export function formatSseFrame(event: ChangeEvent): string {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

type Subscriber = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  filter: EventFilter;
};

/**
 * In-isolate pub/sub with a bounded replay buffer.
 *
 * A module-level instance is shared by every `createSupernoteApp()` call in the same runtime:
 * on the Node server the app is built once, and in a Worker isolate a long-lived SSE response
 * keeps its isolate alive, so subscriptions do see writes handled there. Cross-isolate delivery
 * is exactly what webhooks are for, and the SSE route says so in its own documentation.
 */
export class ChangeFeed {
  private readonly subscribers = new Set<Subscriber>();
  private readonly recent: ChangeEvent[] = [];

  constructor(private readonly maxRecent = 200) {}

  /** Events newer than `lastId`, oldest first (empty when the id has fallen out of the buffer). */
  replay(lastId: string | undefined): ChangeEvent[] {
    if (!lastId) return [];
    const idx = this.recent.findIndex((e) => e.id === lastId);
    if (idx === -1) return [];
    return this.recent.slice(idx + 1);
  }

  subscribe(
    filter: EventFilter,
    lastId?: string,
  ): { stream: ReadableStream<Uint8Array>; close: () => void } {
    const encoder = new TextEncoder();
    let sub: Subscriber;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      this.subscribers.delete(sub);
    };
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        sub = { controller, filter };
        this.subscribers.add(sub);
        try {
          controller.enqueue(
            encoder.encode(
              `retry: 3000\nevent: hello\ndata: ${JSON.stringify({ ok: true, types: [...(filter.types ?? [])], memo_id: filter.memoId ?? null })}\n\n`,
            ),
          );
          for (const event of this.replay(lastId)) {
            if (matchesFilter(event, filter)) controller.enqueue(encoder.encode(formatSseFrame(event)));
          }
        } catch {
          cleanup();
        }
        // A comment frame keeps proxies from closing an idle stream; it is not an event.
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch {
            cleanup();
          }
        }, 15_000);
      },
      cancel: cleanup,
    });
    return { stream, close: cleanup };
  }

  publish(event: ChangeEvent): void {
    this.recent.push(event);
    if (this.recent.length > this.maxRecent) this.recent.splice(0, this.recent.length - this.maxRecent);
    const frame = new TextEncoder().encode(formatSseFrame(event));
    for (const sub of [...this.subscribers]) {
      if (!matchesFilter(event, sub.filter)) continue;
      try {
        sub.controller.enqueue(frame);
      } catch {
        this.subscribers.delete(sub);
      }
    }
  }
}

/** The process-wide feed (see the class comment for why it is a singleton). */
export const changeFeed = new ChangeFeed();

/**
 * Is this URL safe for the server itself to POST to?
 *
 * A webhook URL is an outbound request the server makes, so without a guard an admin token could
 * turn Braidlog into an SSRF probe of `http://169.254.169.254/` or `http://localhost:6379`.
 * Only http(s), no embedded credentials, and no loopback/private/link-local target — unless the
 * host app explicitly opts in for a local test receiver.
 */
export function isAllowedWebhookUrl(raw: string, allowPrivate = false): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  if (url.username || url.password) return false;
  if (allowPrivate) return true;
  let host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return false;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return false;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    if (a >= 224) return false;
  }
  if (host.includes(":")) {
    if (host === "::1" || host === "::" || /^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return false;
  }
  return true;
}

/** `X-Braidlog-Signature: sha256=<hex>` — an HMAC over the exact request body. */
export async function webhookSignature(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
