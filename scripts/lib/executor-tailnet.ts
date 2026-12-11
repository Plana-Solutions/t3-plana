import {
  buildTailscaleHttpsBaseUrl,
  disableTailscaleServe,
  ensureTailscaleServe,
  readTailscaleServeStatus,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";

const Entries = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));
const Scope = Schema.Struct({ TCP: Entries, Web: Entries, AllowFunnel: Entries });
const Nested = Schema.optional(Schema.Record(Schema.String, Scope));
const decodeStatus = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.NullOr(Schema.Struct({ ...Scope.fields, Services: Nested, Foreground: Nested })),
  ),
);

const onPort = (entries: typeof Entries.Type, port: number) =>
  Object.entries(entries ?? {}).filter(([key]) => key.endsWith(`:${port}`));

export const executorRouteState = Effect.fn("executorRouteState")(function* (
  raw: string,
  origin: string,
) {
  const config = yield* decodeStatus(raw);
  if (!config) return "vacant" as const;
  const url = new URL(origin);
  const port = Number(url.port || 443);
  const occupied = (scope: typeof Scope.Type) =>
    scope.TCP?.[port] !== undefined || onPort(scope.Web, port).length > 0;
  const nested = [
    ...Object.values(config.Services ?? {}),
    ...Object.values(config.Foreground ?? {}),
  ];
  if (
    nested.some(occupied) ||
    [config, ...nested].some((scope) =>
      onPort(scope.AllowFunnel, port).some(([, enabled]) => enabled !== false),
    )
  )
    return "occupied" as const;
  if (!occupied(config)) return "vacant" as const;
  const web = onPort(config.Web, port);
  return web.length === 1 &&
    web[0]?.[0] === url.host &&
    Equal.equals(config.TCP?.[port], { HTTPS: true }) &&
    Equal.equals(web[0][1], { Handlers: { "/": { Proxy: `http://127.0.0.1:${port}` } } })
    ? ("ours" as const)
    : ("occupied" as const);
});

const inspect = (origin: string) =>
  readTailscaleServeStatus.pipe(Effect.flatMap((raw) => executorRouteState(raw, origin)));

export const tailnetOrigin = Effect.fn("tailnetOrigin")(function* (
  port: number,
  previous?: string,
) {
  const status = yield* readTailscaleStatus;
  if (!status.running || !status.magicDnsName || status.httpsServeEnabled === false) return;
  const origin = new URL(
    buildTailscaleHttpsBaseUrl({ magicDnsName: status.magicDnsName, servePort: port }),
  ).origin;
  const state = yield* inspect(origin);
  if (state === "vacant" || (state === "ours" && previous === origin)) return origin;
});

export class ExecutorShareError extends Schema.TaggedError<ExecutorShareError>()(
  "ExecutorShareError",
  { message: Schema.String },
) {}

export const shareExecutorTailnet = Effect.fn("shareExecutorTailnet")(function* (
  origin: string,
  port: number,
) {
  const state = yield* inspect(origin);
  if (state === "occupied")
    return yield* new ExecutorShareError({ message: "Tailscale Serve port is in use" });
  if (state === "vacant") {
    yield* ensureTailscaleServe({ localPort: port, servePort: port, localHost: "127.0.0.1" });
    if ((yield* inspect(origin)) !== "ours") {
      return yield* new ExecutorShareError({
        message: "Tailscale did not publish the private Executor route.",
      });
    }
  }
});

export const unshareExecutorTailnet = Effect.fn("unshareExecutorTailnet")(function* (
  origin: string,
) {
  if ((yield* inspect(origin)) === "ours")
    yield* disableTailscaleServe({ servePort: Number(new URL(origin).port), mount: "/" });
});
