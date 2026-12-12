// @effect-diagnostics globalTimers:off -- WebSocket callbacks own the handshake and RPC deadlines.
import * as Schema from "effect/Schema";

export type RecordValue = Record<string, unknown>;
export const record = (value: unknown): RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
export const rows = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
export type Listener = (event: string, payload: RecordValue) => void;

// Do not forward arbitrary Gateway errors; they may echo credentials or message contents.
export class GatewayRefusal extends Schema.TaggedError<
  GatewayRefusal,
  { readonly brand: unique symbol }
>()("GatewayRefusal", {}) {}

type PendingAbort = {
  sessionKey: string;
  runId: string;
  inFlight: boolean;
  delay: number;
  timer: ReturnType<typeof setTimeout> | undefined;
};

const isRefusal = Schema.is(GatewayRefusal);

export class Gateway {
  private readonly cancellations = new Map<string, PendingAbort>();
  private socket: WebSocket | undefined;
  private ready: Promise<string> | undefined;
  private closed = false;
  private sequence = 0;
  private pending = new Map<
    string,
    { resolve: (value: RecordValue) => void; reject: (error: Error) => void }
  >();
  private listeners = new Map<string, Listener>();
  private readonly url: string;
  readonly #token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.#token = token;
  }

  listen(id: string, listener: Listener) {
    this.listeners.set(id, listener);
    return () => this.listeners.delete(id);
  }

  close() {
    this.closed = true;
    for (const p of this.cancellations.values()) clearTimeout(p.timer);
    this.cancellations.clear();
    this.socket?.close();
  }

  queueAbort(sessionKey: string, runId: string) {
    if (this.closed || this.cancellations.has(runId)) return;
    const pending: PendingAbort = {
      sessionKey,
      runId,
      inFlight: false,
      delay: 1000,
      timer: undefined,
    };
    this.cancellations.set(runId, pending);
    void this.tryAbort(pending);
  }

  private async tryAbort(pending: PendingAbort) {
    if (this.closed || pending.inFlight) return;
    clearTimeout(pending.timer);
    pending.inFlight = true;
    try {
      const reply = await this.call("chat.abort", {
        sessionKey: pending.sessionKey,
        runId: pending.runId,
      });
      if (reply.aborted === true || (reply.ok === true && reply.aborted === false)) {
        this.cancellations.delete(pending.runId);
        return;
      }
    } catch (cause) {
      if (isRefusal(cause)) return;
    } finally {
      pending.inFlight = false;
    }
    if (this.closed) return;
    pending.timer = setTimeout(() => void this.tryAbort(pending), pending.delay);
    pending.delay = Math.min(30000, pending.delay * 2);
  }

  connect() {
    if (this.closed) throw new Error("Gateway closed");
    if (this.ready) return this.ready;
    const url = new URL(this.url);
    const localWs =
      url.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(url.protocol === "wss:" || localWs)
    ) {
      throw new Error("Use a secure Gateway URL");
    }
    const socket = (this.socket = new WebSocket(url.href));
    this.ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => disconnect(), 10000);
      const disconnect = () => {
        if (this.socket !== socket) return;
        clearTimeout(timer);
        this.socket = undefined;
        this.ready = undefined;
        const error = new Error("OpenClaw Gateway disconnected");
        reject(error);
        for (const req of this.pending.values()) req.reject(error);
        this.pending.clear();
        for (const listener of this.listeners.values()) listener("disconnect", {});
        socket.close();
      };
      socket.onclose = disconnect;
      socket.onerror = disconnect;
      socket.onmessage = ({ data }) => {
        if (this.socket !== socket || typeof data !== "string") return;
        let frame: RecordValue;
        try {
          frame = record(JSON.parse(data));
        } catch {
          return disconnect();
        }
        const payload = record(frame.payload);
        if (frame.type === "res" && typeof frame.id === "string") {
          const req = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          if (frame.ok === true) req?.resolve(payload);
          else {
            const code = record(frame.error).code;
            req?.reject(
              code === "INVALID_REQUEST" || code === "FORBIDDEN" || code === "UNAUTHORIZED"
                ? new GatewayRefusal()
                : new Error("OpenClaw could not complete the request"),
            );
          }
        } else if (frame.event === "connect.challenge") {
          void this.request("connect", {
            minProtocol: 4,
            maxProtocol: 4,
            client: { id: "cli", version: "1", platform: "node", mode: "cli" },
            role: "operator",
            scopes: ["operator.read", "operator.write"],
            auth: { token: this.#token },
            caps: ["tool-events"],
          }).then((hello) => {
            clearTimeout(timer);
            resolve(String(record(hello.server).version ?? ""));
            for (const p of this.cancellations.values()) void this.tryAbort(p);
          }, disconnect);
        } else if (typeof frame.event === "string" && typeof payload.runId === "string") {
          this.listeners.get(payload.runId)?.(frame.event, payload);
        }
      };
    });
    return this.ready;
  }

  private request(method: string, params: RecordValue) {
    const id = String(++this.sequence);
    return new Promise<RecordValue>((resolve, reject) => {
      const finish =
        <T>(fn: (v: T) => void) =>
        (v: T) => {
          clearTimeout(timer);
          this.pending.delete(id);
          fn(v);
        };
      const timer = setTimeout(() => finish(reject)(new Error("Gateway request timed out")), 15000);
      this.pending.set(id, { resolve: finish(resolve), reject: finish(reject) });
      try {
        this.socket!.send(JSON.stringify({ type: "req", id, method, params }));
      } catch {
        finish(reject)(new Error("Gateway send failed"));
      }
    });
  }

  async call(method: string, params: RecordValue = {}) {
    await this.connect();
    return this.request(method, params);
  }
}
