/**
 * Outbound HTTPS-443 Long-Poll Bridge (`poll://<channel>`).
 * Enables local/home coding nodes behind strict NAT or DPI-filtered ISPs
 * (where cloudflared port 7844 is reset) to connect reliably over standard
 * outbound HTTPS port 443 to Cloudflare Workers Durable Objects.
 */

export interface PollDispatchPayload {
  req_id: string;
  channel: string;
  endpoint_url: string;
  headers: Record<string, string>;
  body: string;
}

interface PendingRpc {
  payload: PollDispatchPayload;
  resolve: (res: Response) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  dispatched: boolean;
}

interface PollerWaiter {
  channels: Set<string>;
  resolve: (payload: PollDispatchPayload | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function isPollEndpointUrl(endpointUrl: string): boolean {
  return endpointUrl.trim().toLowerCase().startsWith("poll://");
}

export function extractPollChannel(endpointUrl: string): string {
  const u = new URL(endpointUrl);
  return u.hostname.toLowerCase();
}

export const MAX_QUEUED_PER_CHANNEL = 64;
const NULL_BODY_STATUSES = new Set([101, 204, 304]);

export class OutboundPollBroker {
  private readonly pendingByReqId = new Map<string, PendingRpc>();
  private readonly queuedByChannel = new Map<string, PendingRpc[]>();
  private readonly waiters: PollerWaiter[] = [];
  private rrCursor = 0;

  public dispatch(
    endpointUrl: string,
    headers: Record<string, string>,
    body: string,
    timeoutMs: number
  ): Promise<Response> {
    const channel = extractPollChannel(endpointUrl);
    const reqId = `pr_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

    // Strip hop-by-hop / auth headers; only forward safe MCP protocol headers
    // (never forward remote Mcp-Session-Id to local poll bridge)
    const fwdHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "content-type" ||
        lower === "accept" ||
        lower === "mcp-protocol-version"
      ) {
        fwdHeaders[k] = v;
      }
    }

    const payload: PollDispatchPayload = {
      req_id: reqId,
      channel,
      endpoint_url: endpointUrl,
      headers: fwdHeaders,
      body
    };

    // Enforce bounded queue depth per channel when no poller is currently parked
    const existingQueue = this.queuedByChannel.get(channel);
    const hasWaiter = this.waiters.some((w) => w.channels.has(channel));
    if (!hasWaiter && existingQueue && existingQueue.length >= MAX_QUEUED_PER_CHANNEL) {
      return Promise.reject(
        new Error(`Outbound poll queue full for channel '${channel}' (limit ${MAX_QUEUED_PER_CHANNEL}).`)
      );
    }

    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removePending(reqId, channel);
        const err = new Error(`Outbound poll node '${channel}' did not respond within ${timeoutMs}ms.`);
        err.name = "AbortError";
        reject(err);
      }, timeoutMs);

      const entry: PendingRpc = {
        payload,
        resolve,
        reject,
        timer,
        dispatched: false
      };
      this.pendingByReqId.set(reqId, entry);

      // Wake the freshest parked poller (LIFO) watching this channel to avoid
      // handing jobs to an older poller at the edge of its poll/network timeout.
      let waiterIdx = -1;
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        if (this.waiters[i]!.channels.has(channel)) {
          waiterIdx = i;
          break;
        }
      }
      if (waiterIdx !== -1) {
        const waiter = this.waiters.splice(waiterIdx, 1)[0]!;
        clearTimeout(waiter.timer);
        entry.dispatched = true;
        waiter.resolve(payload);
        return;
      }

      // Otherwise queue briefly until a poller reconnects (bounded by MAX_QUEUED_PER_CHANNEL)
      const q = this.queuedByChannel.get(channel) ?? [];
      q.push(entry);
      this.queuedByChannel.set(channel, q);
    });
  }

  public waitForNext(
    channels: string[],
    waitMs = 20_000,
    signal?: AbortSignal
  ): Promise<PollDispatchPayload | null> {
    if (signal?.aborted) {
      return Promise.resolve(null);
    }
    const normalized = channels
      .map((c) => c.trim().toLowerCase())
      .filter((c) => c.length > 0);
    if (normalized.length === 0) {
      return Promise.resolve(null);
    }

    // Return immediately using fair round-robin across channels so a burst on one
    // channel (e.g. local-node) never starves sibling channels (local-cbm, local-serena).
    const start = this.rrCursor % normalized.length;
    for (let offset = 0; offset < normalized.length; offset++) {
      const idx = (start + offset) % normalized.length;
      const ch = normalized[idx]!;
      const q = this.queuedByChannel.get(ch);
      if (q && q.length > 0) {
        const next = q.shift()!;
        if (q.length === 0) this.queuedByChannel.delete(ch);
        next.dispatched = true;
        this.rrCursor = (idx + 1) % normalized.length;
        return Promise.resolve(next.payload);
      }
    }

    const clampedWait = Math.min(Math.max(1000, waitMs), 25_000);
    return new Promise<PollDispatchPayload | null>((resolve) => {
      let settled = false;
      const finish = (payload: PollDispatchPayload | null): void => {
        if (settled) return;
        settled = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        resolve(payload);
      };
      const onAbort = (): void => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        clearTimeout(waiter.timer);
        finish(null);
      };
      const waiter: PollerWaiter = {
        channels: new Set(normalized),
        resolve: finish,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          finish(null);
        }, clampedWait)
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  public submitReply(
    reqId: string,
    status: number,
    headers: Record<string, string>,
    body: string
  ): boolean {
    const entry = this.pendingByReqId.get(reqId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.removePending(reqId, entry.payload.channel);
    const respHeaders = new Headers();
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === "string") respHeaders.set(k, v);
    }
    const respBody = NULL_BODY_STATUSES.has(status) ? null : body;
    entry.resolve(new Response(respBody, { status, headers: respHeaders }));
    return true;
  }

  private removePending(reqId: string, channel: string): void {
    this.pendingByReqId.delete(reqId);
    const q = this.queuedByChannel.get(channel);
    if (q) {
      const idx = q.findIndex((item) => item.payload.req_id === reqId);
      if (idx !== -1) q.splice(idx, 1);
      if (q.length === 0) this.queuedByChannel.delete(channel);
    }
  }
}
