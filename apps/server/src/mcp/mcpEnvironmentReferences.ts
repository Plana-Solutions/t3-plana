import type { McpServerTransport, McpServerVariable, ResolvedMcpServer } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readLoginShellVariables } from "../os-jank.ts";

const LOGIN_SHELL_CACHE_TTL_MS = 60_000;
const loginShellCacheBySpawner = new WeakMap<
  ChildProcessSpawner.ChildProcessSpawner["Service"],
  Map<string, { readonly at: number; readonly value: string }>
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
export function environmentReferenceNames(servers: ReadonlyArray<ResolvedMcpServer>) {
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
 * that isn't set, with no default, is left out: it would start without its credential.
 */
export function expandEnvironmentReferences(
  servers: ReadonlyArray<ResolvedMcpServer>,
  lookup: (name: string) => string | undefined,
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
      return [];
    }
    return [{ ...server, transport }];
  });
  return { servers: expanded, missing };
}

/**
 * Expands `${NAME}` references for `servers` from `HostProcess.Environment` and login-shell
 * variables, returning a 1:1 list in which a server with an unset variable keeps its references,
 * plus the unset names (`missing`).
 */
export const expandServerTransports = Effect.fn("mcpEnvironmentReferences.expandServerTransports")(
  function* (
    servers: ReadonlyArray<ResolvedMcpServer>,
    spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  ) {
    const names = environmentReferenceNames(servers);
    if (names.length === 0) {
      return { servers, missing: [] as ReadonlyArray<string> };
    }
    const environment = yield* HostProcess.Environment;
    const unset = names.filter((name) => environment[name] === undefined);
    const shell: Partial<Record<string, string>> = {};
    if (unset.length > 0 && Option.isSome(spawner)) {
      const now = yield* Clock.currentTimeMillis;
      let loginShellCache = loginShellCacheBySpawner.get(spawner.value);
      if (loginShellCache === undefined) {
        loginShellCache = new Map();
        loginShellCacheBySpawner.set(spawner.value, loginShellCache);
      }
      const toProbe: Array<string> = [];
      for (const name of unset) {
        const cached = loginShellCache.get(name);
        if (
          cached !== undefined &&
          now >= cached.at &&
          now - cached.at < LOGIN_SHELL_CACHE_TTL_MS
        ) {
          shell[name] = cached.value;
        } else {
          toProbe.push(name);
        }
      }
      if (toProbe.length > 0) {
        const fetched = yield* readLoginShellVariables(toProbe).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        );
        // Cache only resolved values: readLoginShellVariables collapses probe failures into {}.
        for (const name of toProbe) {
          const value = fetched[name];
          if (value !== undefined) {
            loginShellCache.set(name, { at: now, value });
            shell[name] = value;
          }
        }
      }
    }
    const lookup = (name: string) => environment[name] ?? shell[name];
    const expanded: Array<ResolvedMcpServer> = [];
    const missing: Array<string> = [];
    for (const server of servers) {
      const result = expandEnvironmentReferences([server], lookup);
      missing.push(...result.missing);
      expanded.push(result.servers[0] ?? server);
    }
    return { servers: expanded, missing };
  },
);

/** Expands `${NAME}` references on one server transport, returning it when HTTP and fully set. */
export const expandServerTransport = Effect.fn("mcpEnvironmentReferences.expandServerTransport")(
  function* (
    name: string,
    transport: McpServerTransport,
    spawner: Option.Option<ChildProcessSpawner.ChildProcessSpawner["Service"]>,
  ) {
    const {
      servers: [ready],
      missing,
    } = yield* expandServerTransports([{ name, transport }], spawner);
    return {
      ready: missing.length === 0 && ready?.transport.type === "http" ? ready : undefined,
      missing,
    };
  },
);
