import * as Sse from "effect/encoding/Sse";
import * as Predicate from "effect/Predicate";

import { readDesktopPrimaryBearerToken } from "../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import {
  authorizeWorkspaceMcpRequest,
  hasPrimaryEnvironment,
  readWorkspaceMcpEnvironmentId,
} from "./workspaceMcpEnvironment";

const EVENTS_PATH = "/api/workspace-mcp-apps/events";
const EVENTS_RETRY_MS = 2_000;
const EVENTS_RETRY_MAX_MS = 30_000;

function workspaceMcpUrl(path: string): string {
  return new URL(path, resolvePrimaryEnvironmentHttpUrl("/")).toString();
}

function withHeaders(init: RequestInit, extra: Readonly<Record<string, string>>): Headers {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

/**
 * With a primary: desktop sends its bearer token without cookies, a browser its session cookie.
 * Without one, as in the hosted app, the connected environment answers on its own origin.
 * Null means the caller should use `EventSource`, which sends cookies but no headers.
 */
async function send(
  path: string,
  init: RequestInit,
  cookieTransport: "fetch" | "event-source",
): Promise<Response | null> {
  const environmentId = readWorkspaceMcpEnvironmentId();
  if (environmentId === null) {
    const bearerToken = await readDesktopPrimaryBearerToken();
    if (bearerToken) {
      return fetch(workspaceMcpUrl(path), {
        ...init,
        headers: withHeaders(init, { authorization: `Bearer ${bearerToken}` }),
        credentials: "omit",
      });
    }
    if (cookieTransport === "event-source") return null;
    return fetch(workspaceMcpUrl(path), { ...init, credentials: "include" });
  }
  const method = (init.method ?? "GET").toUpperCase() as "GET" | "POST";
  let rejectedAccessToken: string | undefined;
  for (;;) {
    const authorized = await authorizeWorkspaceMcpRequest(environmentId, {
      method,
      path,
      ...(rejectedAccessToken === undefined ? {} : { rejectedAccessToken }),
    });
    const res = await fetch(authorized.url, {
      ...init,
      headers: withHeaders(init, { ...authorized.headers }),
      credentials: authorized.sendsCookies ? "include" : "omit",
    });
    // A token the environment refuses before its expiry renews once, as the other calls do.
    if (
      res.status !== 401 ||
      authorized.accessToken === undefined ||
      rejectedAccessToken !== undefined
    ) {
      return res;
    }
    rejectedAccessToken = authorized.accessToken;
  }
}

export async function workspaceMcpFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return (await send(path, init, "fetch"))!;
}

async function readEventData(body: ReadableStream<Uint8Array>, onData: (data: string) => void) {
  const parser = Sse.makeParser((event) => {
    if (event._tag === "Event") onData(event.data);
  });
  const reader = body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const error = parser.feed(decoder.decode(value, { stream: true }));
    if (error !== undefined) throw error;
  }
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

/** A token renewal the connection reports as blocked, not transient, will not succeed on retry. */
const isBlockedRenewal = (error: unknown) =>
  Predicate.isTagged(error, "RemoteEnvironmentAuthFetchError") &&
  Predicate.hasProperty(error, "cause") &&
  Predicate.isTagged(error.cause, "ConnectionBlockedError");

/** `refused`: the server rejected the credentials, so the stream has ended for good. */
export type WorkspaceMcpEventsError = "retrying" | "refused";

/**
 * Delivers each event's data until the returned function is called. `EventSource` cannot send an
 * authorization header, so desktop and a connected environment read the stream with `fetch` and
 * reconnect themselves, backing off; a browser on the server's own origin keeps `EventSource`.
 */
export function subscribeWorkspaceMcpEvents(
  onData: (data: string) => void,
  onError: (reason: WorkspaceMcpEventsError) => void,
): () => void {
  const abort = new AbortController();
  const { signal } = abort;
  void (async () => {
    let retryMs = EVENTS_RETRY_MS;
    while (!signal.aborted) {
      let refused = false;
      try {
        const res = await send(EVENTS_PATH, { signal }, "event-source");
        if (res === null) {
          // No primary and nothing connected yet: wait for the environment rather than
          // open a stream on the page's own origin, which serves only assets.
          if (!hasPrimaryEnvironment()) throw new Error("no environment connected");
          if (signal.aborted) return;
          const source = new EventSource(workspaceMcpUrl(EVENTS_PATH), { withCredentials: true });
          source.addEventListener("message", (event) => onData(String(event.data)));
          source.addEventListener("error", () => onError("retrying"));
          signal.addEventListener("abort", () => source.close());
          return;
        }
        if (res.status === 401 || res.status === 403) {
          refused = true;
          void res.body?.cancel();
        } else {
          if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
          const openedAt = Date.now();
          try {
            await readEventData(res.body, onData);
          } finally {
            // Only a stream that stayed up resets the delay; one dropped at once keeps backing off.
            if (Date.now() - openedAt >= EVENTS_RETRY_MAX_MS) retryMs = EVENTS_RETRY_MS;
          }
        }
      } catch (error) {
        // Reconnects below, as EventSource would, unless the environment refused for good.
        refused = isBlockedRenewal(error);
      }
      if (signal.aborted) return;
      onError(refused ? "refused" : "retrying");
      if (refused) return;
      await wait(retryMs, signal);
      retryMs = Math.min(retryMs * 2, EVENTS_RETRY_MAX_MS);
    }
  })();
  return () => abort.abort();
}
