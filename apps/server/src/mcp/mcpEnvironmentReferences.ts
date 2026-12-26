import type { McpServerVariable, ResolvedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";

const LOGIN_SHELL_CACHE_TTL_MS = 60_000;
type ShellCache = Map<string, { readonly at: number; readonly value: string }>;
const loginShellCacheBySpawner = new WeakMap<
  ChildProcessSpawner.ChildProcessSpawner["Service"],
  ShellCache
>();

// `${NAME}` and `${NAME:-default}` as in Claude Code's .mcp.json, and `${env:NAME}` as in Cursor's.
export const REFERENCE = /\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const serverValues = (server: ResolvedMcpServer): ReadonlyArray<string> =>
  server.transport.type === "stdio"
    ? [
        server.transport.command,
        ...server.transport.args,
        ...server.transport.env.map((v) => v.value),
      ]
    : [
        server.transport.url,
        ...server.transport.headers.map((v) => v.value),
        ...(server.transport.oauth === undefined
          ? []
          : [server.transport.oauth.clientId, server.transport.oauth.clientSecret?.value ?? ""]),
      ];

/** The environment variables the servers name, each once. */
function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
  const names = new Set<string>();
  for (const server of servers) {
    for (const value of serverValues(server)) {
      for (const match of value.matchAll(REFERENCE)) names.add(match[1]!);
    }
  }
  return [...names];
}

/**
 * The servers with each reference replaced by its variable's value. A server naming a variable
 * that isn't set, with no default, must not start without its credential.
 */
function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
  keepMissing: boolean,
): { readonly servers: ReadonlyArray<ResolvedMcpServer>; readonly missing: ReadonlyArray<string> } {
  const missing: string[] = [];
  const expanded = servers.flatMap((server): ReadonlyArray<ResolvedMcpServer> => {
    const unset = new Set<string>();
    const expand = (value: string) =>
      value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
        const variable = lookup(name);
        // As in a shell, a default also stands in for an empty variable.
        if (fallback !== undefined)
          return variable === undefined || variable === "" ? fallback : variable;
        if (variable === undefined) unset.add(name);
        return variable ?? "";
      });
    const variables = (list: ReadonlyArray<McpServerVariable>) =>
      list.map((variable) => ({ ...variable, value: expand(variable.value) }));
    const transport =
      server.transport.type === "stdio"
        ? {
            ...server.transport,
            command: expand(server.transport.command),
            args: server.transport.args.map(expand),
            env: variables(server.transport.env),
          }
        : {
            ...server.transport,
            url: expand(server.transport.url),
            headers: variables(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    ...server.transport.oauth,
                    clientId: expand(server.transport.oauth.clientId),
                    ...(server.transport.oauth.clientSecret === undefined
                      ? {}
                      : {
                          clientSecret: {
                            ...server.transport.oauth.clientSecret,
                            value: expand(server.transport.oauth.clientSecret.value),
                          },
                        }),
                  },
                }),
          };
    if (unset.size > 0) {
      missing.push(...[...unset].map((name) => `${server.name} ${name}`));
      return keepMissing ? [server] : [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing };
}

// Every new agent session sees fresh credentials. Sign-in keeps unresolved servers in place
// for route lookup, and pages refuse them. Both can reuse successful shell probes briefly.
export const expandServerTransports = Effect.fn("mcpEnvironmentReferences.expandServerTransports")(
  function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
    spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
    target: "session" | "ui",
  ) {
    const names = environmentReferenceNames(servers);
    if (!names.length) return { servers, missing: [] as ReadonlyArray<string>, dynamic: false };
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> = {};
    if (unset.length && Option.isSome(spawner)) {
      const now = yield* Clock.currentTimeMillis;
      const cache: ShellCache | undefined =
        target === "ui" ? (loginShellCacheBySpawner.get(spawner.value) ?? new Map()) : undefined;
      const toProbe = unset.filter((name) => {
        const entry = cache?.get(name);
        if (!entry || now < entry.at || now - entry.at >= LOGIN_SHELL_CACHE_TTL_MS) return true;
        shell[name] = entry.value;
        return false;
      });
      if (toProbe.length) {
        const fetched = yield* readLoginShellVariables(toProbe).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        );
        if (cache) loginShellCacheBySpawner.set(spawner.value, cache);
        for (const [name, value] of Object.entries(fetched)) {
          if (value === undefined) continue;
          shell[name] = value;
          cache?.set(name, { at: now, value });
        }
      }
    }
    return {
      ...expandEnvironmentReferences(
        servers,
        (name) => environment[name] ?? shell[name],
        target === "ui",
      ),
      dynamic: true,
    };
  },
);
