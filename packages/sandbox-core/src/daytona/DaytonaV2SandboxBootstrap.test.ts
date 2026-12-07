import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DaytonaV2SandboxBootstrap from "./DaytonaV2SandboxBootstrap.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;

describe("DaytonaV2SandboxBootstrap", () => {
  it.effect(
    "mounts Archil, starts one link-then-serve process with the link token in its env only, and starts t3 without pre-seeded secrets",
    () => {
      const seenDirs: Array<string> = [];
      const seenExecs: Array<ReadonlyArray<string>> = [];
      const seenStarts: Array<{
        readonly command: ReadonlyArray<string>;
        readonly env?: Record<string, string>;
      }> = [];

      const writtenFiles = new Map<string, string>();
      let archilMounted = false;
      let alive = false;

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
        exec: (command: ReadonlyArray<string>) =>
          Effect.sync(() => {
            seenExecs.push(command);
            if (command[0] === "mountpoint") {
              return { exitCode: archilMounted ? 0 : 32, stdout: "", stderr: "", result: "" };
            }
            if (command[0] === "archil") {
              archilMounted = true;
              return { exitCode: 0, stdout: "", stderr: "", result: "" };
            }
            if (command[2]!.includes("link-then-serve.lock")) {
              return { exitCode: 0, stdout: "", stderr: "", result: "" };
            }
            return { exitCode: alive ? 0 : 1, stdout: "", stderr: "", result: "" };
          }),
        start: (
          command: ReadonlyArray<string>,
          options?: { readonly env?: Record<string, string> },
        ) =>
          Effect.sync(() => {
            seenStarts.push({
              command,
              ...(options?.env === undefined ? {} : { env: options.env }),
            });
            alive = command[0] === "bash";
            return { id: `proc-${seenStarts.length}`, output: Stream.empty };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;

      const fakeClient = {
        get: (sandboxId: string) =>
          Effect.succeed(sandboxId === "sbx_acme_1" ? fakeSandbox : undefined),
      } as unknown as DaytonaV2.CreateSandboxClient;

      const layer = DaytonaV2SandboxBootstrap.layer.pipe(
        Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
      );
      const archil = { diskId: "dsk-acme-1", mountToken: Redacted.make("archil-mount-secret") };
      const base = {
        target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
        environmentId: EnvironmentId.make("env-acme-1"),
        orgId: "org_acme",
        relayUrl: "https://relay.planasolutions.ai",
        archil,
      };

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const linked = yield* bootstrapper.bootstrapAndStartLink({ ...base, linkToken: "link-1" });
        expect(linked).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          archilMounted: true,
        });

        const started = yield* bootstrapper.startT3Server(base);
        expect(started).toEqual({
          environmentId: EnvironmentId.make("env-acme-1"),
          externalId: "sbx_acme_1",
          t3ProcessId: "proc-2",
          archilMounted: true,
        });

        expect(seenDirs).toEqual([
          "/var/lib/t3/env-acme-1/userdata",
          "/mnt/plana",
          "/var/lib/t3/env-acme-1/userdata",
          "/mnt/plana",
        ]);
        expect(writtenFiles).toEqual(
          new Map([["/var/lib/t3/env-acme-1/userdata/environment-id", "env-acme-1\n"]]),
        );
        expect(seenExecs.filter((command) => command[0] === "archil")).toEqual([
          [
            "archil",
            "mount",
            "dsk-acme-1",
            "/mnt/plana",
            "--region",
            "aws-us-east-1",
            "--conditional",
          ],
        ]);
        expect(seenStarts).toHaveLength(2);
        expect(seenStarts[0]?.command.slice(0, 2)).toEqual(["bash", "-lc"]);
        expect(seenStarts[0]?.command[2]).toContain("'connect' 'link' '--headless'");
        expect(seenStarts[0]?.env).toMatchObject({
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
          T3CODE_CLOUDFLARED_PATH: "/usr/local/bin/cloudflared",
          T3CODE_RELAY_LINK_TOKEN: "link-1",
        });
        expect(seenStarts[1]).toMatchObject({
          command: [
            "t3",
            "--host",
            "127.0.0.1",
            "--port",
            "3773",
            "--base-dir",
            "/var/lib/t3/env-acme-1",
            "--no-browser",
          ],
        });
        expect(seenStarts[1]?.env).not.toHaveProperty("T3CODE_RELAY_LINK_TOKEN");
        expect(seenStarts[1]?.env).not.toHaveProperty("ARCHIL_MOUNT_TOKEN");
        expect(seenStarts[1]?.env).not.toHaveProperty("CLOUDFLARED_TUNNEL_TOKEN");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("fails with DaytonaV2BootstrapError when archil mount exits non-zero", () => {
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      exec: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "mount failed", result: "" }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          linkToken: "link-1",
          archil: {
            diskId: "dsk-acme-1",
            mountToken: Redacted.make("archil-mount-secret"),
          },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "mount_archil",
        });
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("fails before linking when the state dir holds a different environment id", () => {
    let started = false;
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.succeed("env-other\n"),
        write: () => Effect.die("must not overwrite an existing environment id"),
      },
      exec: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "", result: "" }),
      start: () =>
        Effect.sync(() => {
          started = true;
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;

    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const result = yield* Effect.result(
        bootstrapper.bootstrapAndStartLink({
          target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
          environmentId: EnvironmentId.make("env-acme-1"),
          orgId: "org_acme",
          relayUrl: "https://relay.planasolutions.ai",
          linkToken: "link-1",
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "DaytonaV2BootstrapError",
          step: "write_environment_id",
        });
      }
      expect(started).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("kills a process it never saw start before letting the next call in", () => {
    const events: Array<string> = [];
    let starts = 0;
    const fakeSandbox = {
      sandboxId: "sbx_acme_1",
      files: {
        makeDir: () => Effect.undefined,
        readText: () => Effect.fail({ _tag: "FileNotFound" }),
        write: () => Effect.undefined,
      },
      // The lock is free, and no check ever finds the started server's pid.
      exec: (command: ReadonlyArray<string>) =>
        Effect.sync(() => {
          if (command[2]!.startsWith("rmdir")) events.push("release");
          return {
            exitCode: command[2]!.startsWith("mkdir") ? 0 : 1,
            stdout: "",
            stderr: "",
            result: "",
          };
        }),
      start: () =>
        Effect.sync(() => {
          starts += 1;
          const id = `proc-serve-${starts}`;
          return {
            id,
            output: Stream.never,
            kill: () =>
              Effect.sync(() => {
                events.push(`kill ${id}`);
              }),
          };
        }),
    } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
    const fakeClient = {
      get: () => Effect.succeed(fakeSandbox),
    } as unknown as DaytonaV2.CreateSandboxClient;
    const layer = DaytonaV2SandboxBootstrap.layer.pipe(
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
    );

    return Effect.gen(function* () {
      const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
      const wake = bootstrapper.bootstrapAndStartLink({
        target: { providerInstanceId: "plana-prod-acme", externalId: "sbx_acme_1" },
        environmentId: EnvironmentId.make("env-acme-1"),
        orgId: "org_acme",
        relayUrl: "https://relay.planasolutions.ai",
        linkToken: "link-1",
        linked: true,
      });

      // The caller gives up while the pid is still missing.
      const interrupted = yield* Effect.forkChild(wake);
      yield* TestClock.adjust("1 second");
      yield* Fiber.interrupt(interrupted);
      expect(events).toEqual(["kill proc-serve-1", "release"]);

      // The pid never shows up.
      const timedOut = yield* Effect.forkChild(Effect.result(wake));
      yield* TestClock.adjust("10 seconds");
      const result = yield* Fiber.join(timedOut);
      expect(Result.isFailure(result) && result.failure).toMatchObject({
        _tag: "DaytonaV2BootstrapError",
        step: "start_t3",
      });
      expect(events).toEqual(["kill proc-serve-1", "release", "kill proc-serve-2", "release"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "keeps one process across calls, restarts a dead or unlinked one, and serves alone when linked",
    () => {
      const execs: Array<string> = [];
      const starts: Array<{ readonly command: ReadonlyArray<string>; readonly env: unknown }> = [];
      let alive = false;
      // How long the running process has run, as `ps -o etimes` reports it.
      let processAgeSeconds = 0;
      const staleStops: Array<number> = [];
      let locked = false;
      let lockTakes = 0;
      // Checks after a start that still find no pid, as when `start` returns before the shell runs.
      let pidPendingChecks = 0;
      const fakeSandbox = {
        sandboxId: "sbx_acme_1",
        files: {
          makeDir: () => Effect.undefined,
          readText: () => Effect.fail({ _tag: "FileNotFound" }),
          write: () => Effect.undefined,
        },
        exec: (command: ReadonlyArray<string>) =>
          Effect.sync(() => {
            if (command[2]!.includes("link-then-serve.lock")) {
              const release = command[2]!.startsWith("rmdir");
              // The lock is held from before the start until the process is confirmed.
              expect(locked).toBe(release);
              locked = !release;
              if (!release) lockTakes += 1;
              return { exitCode: 0, stdout: "", stderr: "", result: "" };
            }
            if (command[2]!.includes("etimes")) {
              // Only the call holding the lock may stop the process.
              expect(locked).toBe(true);
              const olderThan = Number(/-ge (\d+)/u.exec(command[2]!)?.[1]);
              staleStops.push(olderThan);
              if (alive && processAgeSeconds >= olderThan) alive = false;
              return { exitCode: 0, stdout: "", stderr: "", result: "" };
            }
            execs.push("check");
            if (pidPendingChecks > 0 && locked) {
              pidPendingChecks -= 1;
              return { exitCode: 1, stdout: "", stderr: "", result: "" };
            }
            return { exitCode: alive ? 0 : 1, stdout: "", stderr: "", result: "" };
          }),
        start: (command: ReadonlyArray<string>, options?: { readonly env?: unknown }) =>
          Effect.sync(() => {
            alive = true;
            processAgeSeconds = 0;
            pidPendingChecks = 2;
            starts.push({ command, env: options?.env });
            return { id: `proc-${starts.length}`, output: Stream.empty };
          }),
      } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
      const fakeClient = {
        get: () => Effect.succeed(fakeSandbox),
      } as unknown as DaytonaV2.CreateSandboxClient;
      const layer = DaytonaV2SandboxBootstrap.layer.pipe(
        Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(fakeClient, FAKE_RUNTIME_CONTEXT)),
      );

      return Effect.gen(function* () {
        const bootstrapper = yield* DaytonaV2SandboxBootstrap.DaytonaV2SandboxBootstrap;
        const link = (input: { readonly linked: boolean; readonly linkToken: string }) =>
          bootstrapper.bootstrapAndStartLink({
            target: { providerInstanceId: "plana-daytona", externalId: "sbx_acme_1" },
            environmentId: EnvironmentId.make("env-acme-1"),
            orgId: "plana",
            relayUrl: "https://relay.planasolutions.ai",
            extraEnv: { T3CODE_HOSTED_APP_URL: "https://app.example" },
            ...input,
          });

        // Not linked: the process links with the token, then serves. No approval is awaited.
        const first = yield* Effect.forkChild(link({ linked: false, linkToken: "link-1" }));
        yield* TestClock.adjust("1 second");
        expect(yield* Fiber.join(first)).toMatchObject({ externalId: "sbx_acme_1" });
        expect(starts).toHaveLength(1);
        expect(starts[0]?.command[2]).toContain("'connect' 'link' '--headless'");
        expect(starts[0]?.command[2]).toContain("exec 't3' '--host' '127.0.0.1'");
        expect(starts[0]?.env).toMatchObject({
          T3CODE_HOSTED_APP_URL: "https://app.example",
          T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
          T3CODE_RELAY_LINK_TOKEN: "link-1",
        });
        expect(pidPendingChecks).toBe(0);
        expect(locked).toBe(false);

        // A live process the relay has linked is left alone, at the cost of one check and no lock.
        const takesBefore = lockTakes;
        yield* link({ linked: true, linkToken: "link-2" });
        expect(lockTakes).toBe(takesBefore);
        // One still linking is left alone too.
        processAgeSeconds = 5;
        yield* link({ linked: false, linkToken: "link-2" });
        expect(starts).toHaveLength(1);

        // One still running after the relay lost its link is stopped, links again with the new
        // token, then serves.
        processAgeSeconds = 7200;
        const relink = yield* Effect.forkChild(link({ linked: false, linkToken: "link-relink" }));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(relink);
        expect(staleStops).toEqual([60, 60, 60]);
        expect(starts).toHaveLength(2);
        expect(starts[1]?.command[2]).toContain("'connect' 'link' '--headless'");
        expect(starts[1]?.env).toMatchObject({ T3CODE_RELAY_LINK_TOKEN: "link-relink" });
        expect(locked).toBe(false);

        // A dead one linked at the relay is started again as the server alone, with a fresh token.
        alive = false;
        const restart = yield* Effect.forkChild(link({ linked: true, linkToken: "link-3" }));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(restart);
        expect(starts).toHaveLength(3);
        expect(starts[2]?.command[2]).toMatch(/link-then-serve\.pid' && exec 't3' '--host'/);
        expect(starts[2]?.command[2]).not.toContain("'connect' 'link'");
        expect(starts[2]?.env).toMatchObject({ T3CODE_RELAY_LINK_TOKEN: "link-3" });
        expect(locked).toBe(false);
      }).pipe(Effect.provide(layer));
    },
  );
});
