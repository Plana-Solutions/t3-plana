// @effect-diagnostics globalTimers:off -- WebSocket callbacks own the handshake and RPC deadlines.
import * as Schema from "effect/Schema";
import { WebSocket } from "undici";
export type RecordValue = Record<string, unknown>;
export function record(value: unknown): RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}
export function rows(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}
export type Listener = (event: string, payload: RecordValue) => void;

// Do not forward arbitrary Gateway errors. They may echo credentials or message contents.
export class GatewayRefusal extends Schema.TaggedError<
  GatewayRefusal,
  { readonly brand: unique symbol }
>()("GatewayRefusal", {}) {}
export class Gateway {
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
    this.socket?.close();
  }
  connect() {
    if (this.closed) throw new Error("Gateway closed");
    if (this.ready) return this.ready;
    const url = new URL(this.url);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "wss:" ||
        (url.protocol === "ws:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
      )
    )
      throw new Error("Use a secure Gateway URL");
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
        for (const request of this.pending.values()) request.reject(error);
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
          disconnect();
          return;
        }
        const payload = record(frame.payload);
        if (frame.type === "res" && typeof frame.id === "string") {
          const request = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          if (frame.ok === true) request?.resolve(payload);
          else {
            const code = record(frame.error).code;
            request?.reject(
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
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Gateway request timed out"));
      }, 15000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.socket!.send(JSON.stringify({ type: "req", id, method, params }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("Gateway send failed"));
      }
    });
  }
  async call(method: string, params: RecordValue = {}) {
    await this.connect();
    return this.request(method, params);
  }
}
