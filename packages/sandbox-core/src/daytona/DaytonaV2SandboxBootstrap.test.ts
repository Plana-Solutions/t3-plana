import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DaytonaSandbox from "./DaytonaSandbox.ts";
import * as DaytonaV2SandboxBootstrap from "./DaytonaV2SandboxBootstrap.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const encoder = new TextEncoder();

function makeBootstrapLayer(sandbox: DaytonaV2.ScopedDaytonaV2Sandbox) {
  const client = {
    get: (sandboxId: string) =>
      Effect.succeed(sandboxId === sandbox.sandboxId ? sandbox : undefined),
  } as unknown as DaytonaV2.CreateSandboxClient;
  return DaytonaV2SandboxBootstrap.layer.pipe(
    Layer.provide(DaytonaSandbox.layer(client)),
    Layer.provideMerge(Layer.succeed(Alchemy.RuntimeContext, FAKE_RUNTIME_CONTEXT)),
  );
}

describe("DaytonaV2SandboxBootstrap", () => {
  it.effect(
    "creates dirs, persists environment-id, runs t3 connect link --headless, and returns approval URL",
    () => {
      const seenDirs: Array<string> = [];
      const seenStarts: Array<{
        readonly command: ReadonlyArray<string>;
        readonly env?: Record<string, string>;
      }> = [];
      const writtenFiles = new Map<string, string>();

      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: (path: string) =>
            Effect.sync(() => {
              seenDirs.push(path);
            }),
          readText: (path: string) => {
            const text = writtenFiles.get(path);
            return text === undefined
              ? Effect.fail({ _tag: "FileNotFound" })
              : Effect.succeed(text);
          },
          write: (path: string, data: string) =>
            Effect.sync(() => {
              writtenFiles.set(path, data);
            }),
        },
        start: (
          command: ReadonlyArray<string>,
          options?: { readonly env?: Record<string, string> },
        ) =>
          Effect.sync(() => {
            seenStarts.push({
              command,
              ...(options?.env === undefined ? {} : { env: options.env }),
            });
            return {
              id: "proc-link-1",
              output: Stream.fromIterable([
                {
                  stream: "stdout" as const,
                  data: encoder.encode(
                    "T3 Connect\n\n✓ Relay client ready · cloudflared 2026.10.4\n",
                  ),
                },
                {
                  stream: "stdout" as const,
                  data: encoder.encode(
                    '{"url":"https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH","code":"ABCD-EFGH"}\n',
                  ),
                },
              ]),
            };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const linked = yield* bootstrapper.bootstrapAndStartLink({
          externalId: "sbx_acme_1",
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
        });

        expect(linked).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          status: "needs_approval",
          linkProcessId: "proc-link-1",
          verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
          userCode: "ABCD-EFGH",
        });
        expect(seenDirs).toEqual(["/var/lib/t3/env-acme-1/userdata", "/mnt/plana"]);
        expect(writtenFiles).toEqual(
          new Map([["/var/lib/t3/env-acme-1/userdata/environment-id", "env-acme-1\n"]]),
        );
        expect(seenStarts).toHaveLength(1);
        expect(seenStarts[0]).toMatchObject({
          command: ["t3", "connect", "link", "--headless", "--base-dir", "/var/lib/t3/env-acme-1"],
        });
        expect(seenStarts[0]?.env).toMatchObject({
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
          T3CODE_CLOUDFLARED_PATH: "/usr/local/bin/cloudflared",
        });
      }).pipe(Effect.provide(makeBootstrapLayer(fakeSandbox)));
    },
  );

  it.effect("fails before linking when the state dir holds a different environment id", () => {
    let started = false;
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.succeed("env-other\n"),
        write: () => Effect.die("must not overwrite an existing environment id"),
      },
      start: () =>
        Effect.sync(() => {
          started = true;
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          externalId: "sbx_acme_1",
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "write_environment_id",
          reason: "environment_id_mismatch",
        });
      }
      expect(started).toBe(false);
    }).pipe(Effect.provide(makeBootstrapLayer(fakeSandbox)));
  });

  it.effect("kills the link process when it exits without an approval URL", () => {
    const killed: Array<string> = [];
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      start: () =>
        Effect.succeed({
          id: "proc-link-1",
          output: Stream.make({ stream: "stdout" as const, data: encoder.encode("T3 Connect\n") }),
          kill: () =>
            Effect.sync(() => {
              killed.push("proc-link-1");
            }),
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          externalId: "sbx_acme_1",
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "connect_link",
          reason: "exited_before_prompt",
        });
      }
      expect(killed).toEqual(["proc-link-1"]);
    }).pipe(Effect.provide(makeBootstrapLayer(fakeSandbox)));
  });

  it.effect(
    "with thenServe keeps one link-then-serve process and its code across calls, and replaces a dead or expired one",
    () => {
      const files = new Map<string, string>();
      const processOps: Array<string> = [];
      const starts: Array<{ readonly command: ReadonlyArray<string>; readonly env: unknown }> = [];
      const processes = new Map<
        string,
        { readonly id: string; readonly argv: ReadonlyArray<string>; state: "running" | "terminal" }
      >();
      // What the next started process prints: a device code, or an authorization without one.
      let cachedCredential = false;
      let locked = false;
      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: () => Effect.undefined,
          readText: (path: string) => {
            const text = files.get(path);
            return text === undefined
              ? Effect.fail({ _tag: "FileNotFound" })
              : Effect.succeed(text);
          },
          write: (path: string, data: string) =>
            Effect.sync(() => {
              files.set(path, data);
            }),
          remove: (path: string) =>
            Effect.sync(() => {
              if (!files.delete(path)) {
                return Effect.fail({ _tag: "FileNotFound" });
              }
              return Effect.void;
            }).pipe(Effect.flatten),
        },
        processes: {
          getProcess: ({ id }: { readonly id: string }) => {
            processOps.push(`get:${id}`);
            const proc = processes.get(id);
            return proc === undefined
              ? Effect.fail({ _tag: "ProcessNotFound" })
              : Effect.succeed(proc);
          },
          listProcesses: () => {
            processOps.push("list");
            return Effect.succeed({
              items: [...processes.values()].filter((p) => p.state === "running"),
            });
          },
          signalProcess: ({ id, signal }: { readonly id: string; readonly signal?: string }) =>
            Effect.sync(() => {
              processOps.push(`signal:${id}:${signal}`);
              const proc = processes.get(id);
              if (proc !== undefined) {
                proc.state = "terminal";
              }
            }),
        },
        exec: (command: ReadonlyArray<string>) =>
          Effect.sync(() => {
            expect(command[2]!).toContain("link-then-serve.lock");
            const release = command[2]!.startsWith("rmdir");
            // The lock is held from before the check until the process is recorded.
            expect(locked).toBe(release);
            locked = !release;
            return { exitCode: 0, stdout: "", stderr: "", result: "" };
          }),
        start: (command: ReadonlyArray<string>, options?: { readonly env?: unknown }) =>
          Effect.sync(() => {
            const id = `proc-${starts.length + 1}`;
            processes.set(id, { id, argv: command, state: "running" });
            starts.push({ command, env: options?.env });
            const code = `CODE-${starts.length}`;
            return {
              id,
              output: Stream.make({
                stream: "stdout" as const,
                data: encoder.encode(
                  cachedCredential
                    ? '{"alreadyAuthorized":true}\n'
                    : `  https://clerk.example/device?user_code=${code}\nCode: ${code}\n`,
                ),
              }),
            };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const linkWith = (linked: boolean) =>
          bootstrapper
            .bootstrapAndStartLink({
              externalId: "sbx_acme_1",
              environmentId: EnvironmentId.make("env-acme-1"),
              orgId: "plana",
              relayUrl: "https://relay.planasolutions.ai",
              extraEnv: { T3CODE_HOSTED_APP_URL: "https://app.example" },
              thenServe: { ownerUserId: "user_owner", linked },
            })
            .pipe(
              Effect.map((result) =>
                result.status === "needs_approval"
                  ? `${result.linkProcessId}:${result.userCode}`
                  : result.status,
              ),
            );
        const link = linkWith(false);

        expect(yield* link).toBe("proc-1:CODE-1");
        expect(starts[0]?.command.slice(0, 2)).toEqual(["bash", "-lc"]);
        expect(starts[0]?.command[2]).toContain("'connect' 'link' '--headless'");
        expect(starts[0]?.command[2]).toContain("T3_SANDBOX_OWNER_USER_ID='user_owner' node -e");
        expect(starts[0]?.command[2]).toContain("fi; exec 't3' '--host' '127.0.0.1'");
        expect(starts[0]?.env).toMatchObject({
          T3CODE_HOSTED_APP_URL: "https://app.example",
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
        });

        // A poll while the process waits for approval gets the same code and starts nothing.
        yield* TestClock.adjust("5 minutes");
        expect(yield* link).toBe("proc-1:CODE-1");
        expect(starts).toHaveLength(1);

        // The code expired and the process exited.
        processes.get("proc-1")!.state = "terminal";
        expect(yield* link).toBe("proc-2:CODE-2");

        // Still not linked long after the code's lifetime: replaced although alive.
        yield* TestClock.adjust("16 minutes");
        expect(yield* link).toBe("proc-3:CODE-3");
        expect(processOps).toContain("signal:proc-2:SIGTERM");

        // The sandbox already holds a credential: no code is shown, the process is not killed
        // and later polls leave it running.
        processes.get("proc-3")!.state = "terminal";
        cachedCredential = true;
        expect(yield* link).toBe("authorized");
        expect(starts).toHaveLength(4);
        expect(processes.get("proc-4")?.state).toBe("running");
        expect(yield* link).toBe("authorized");
        expect(starts).toHaveLength(4);

        // Linked: a live server is left alone however old it is, a dead one is started again.
        yield* TestClock.adjust("2 hours");
        expect(yield* linkWith(true)).toBe("authorized");
        expect(starts).toHaveLength(4);
        processes.get("proc-4")!.state = "terminal";
        expect(yield* linkWith(true)).toBe("authorized");
        expect(starts).toHaveLength(5);
        expect(locked).toBe(false);
      }).pipe(Effect.provide(makeBootstrapLayer(fakeSandbox)));
    },
  );
});
