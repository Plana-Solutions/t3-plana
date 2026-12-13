import * as Exit from "effect/Exit";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { reserveOutputs, publishOutputs } from "@t3tools/shared/sandboxOutputs";
import * as FileSystem from "effect/FileSystem";
import * as Scope from "effect/Scope";
import { describe, expect, it } from "@effect/vitest";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import {
  SANDBOX_FILES_MOUNTS,
  SandboxFilesCredentialsError,
  type SandboxFilesDeps,
  superviseSandboxFilesMount,
} from "./sandboxFiles.ts";

const HOUR = 3_600_000;
const [filesMount, outputsMount] = SANDBOX_FILES_MOUNTS as [
  (typeof SANDBOX_FILES_MOUNTS)[number],
  (typeof SANDBOX_FILES_MOUNTS)[number],
];

const credentialsExpiringAt = (
  ms: number,
  label: string,
  prefix = "files",
): SandboxBackupCredentials => ({
  AccessKeyId: "key",
  SecretAccessKey: label,
  Token: `token-${label}`,
  Expiration: DateTime.formatIso(DateTime.makeUnsafe(ms)),
  Bucket: "plana-project-files",
  Endpoint: "https://account.eu.r2.cloudflarestorage.com",
  Prefix: `orgs/org-1/${prefix}/`,
});

const makeHarness = (
  fetchCredentials: (
    attempt: number,
  ) => Effect.Effect<SandboxBackupCredentials, SandboxFilesCredentialsError>,
) => {
  const events: Array<string> = [];
  let fetches = 0;
  const deps: SandboxFilesDeps = {
    mount: (options) =>
      Effect.gen(function* () {
        const label = Redacted.value(
          options.credentials.secretAccessKey as Redacted.Redacted<string>,
        );
        events.push(`mount ${options.path} ${options.mode} ${options.prefix} ${label}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => void events.push(`unmount ${label}`)));
        return options.path ?? "";
      }),
    fetchCredentials: () => Effect.suspend(() => fetchCredentials(fetches++)),
  };
  return { events, deps, fetches: () => fetches };
};

const supervise = (harness: ReturnType<typeof makeHarness>, mount = filesMount) =>
  Effect.gen(function* () {
    const fiber = yield* superviseSandboxFilesMount(harness.deps, mount).pipe(
      Effect.scoped,
      Effect.forkChild,
    );
    yield* TestClock.adjust(0);
    return fiber;
  });

describe("superviseSandboxFilesMount", () => {
  it.effect(
    "protects the output path before mount and after revocation without losing local files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const path = root + "/outputs";
        const save = fs.writeFileString(path + "/result", "new");
        yield* fs.makeDirectory(path);
        yield* fs.writeFileString(path + "/result", "legacy");
        yield* reserveOutputs(path);
        const recovery = (yield* fs.readDirectory(root)).find((name) =>
          name.startsWith(".local-recovery-"),
        );
        expect(yield* fs.readFileString(root + "/" + recovery + "/outputs/result")).toBe("legacy");
        expect(yield* Effect.isFailure(fs.makeDirectory(path, { recursive: true }))).toBe(true);
        expect(yield* Effect.isFailure(save)).toBe(true);

        const first = yield* Scope.make();
        const second = yield* Scope.make();
        const oldTarget = yield* fs.makeTempDirectoryScoped({ directory: root });
        const newTarget = yield* fs.makeTempDirectoryScoped({ directory: root });
        yield* publishOutputs(path, oldTarget).pipe(Effect.provideService(Scope.Scope, first));
        yield* publishOutputs(path, newTarget).pipe(Effect.provideService(Scope.Scope, second));
        yield* Scope.close(first, Exit.void);
        yield* save;
        expect(yield* fs.readFileString(newTarget + "/result")).toBe("new");
        yield* Scope.close(second, Exit.void);
        expect(yield* Effect.isFailure(save)).toBe(true);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("mounts read-only files and read-write outputs under their granted prefix", () =>
    Effect.gen(function* () {
      const files = makeHarness(() => Effect.succeed(credentialsExpiringAt(HOUR, "a")));
      const outputs = makeHarness(() =>
        Effect.succeed(credentialsExpiringAt(HOUR, "a", "outputs")),
      );
      const fibers = [yield* supervise(files, filesMount), yield* supervise(outputs, outputsMount)];
      expect(files.events).toEqual([`mount /mnt/plana/files read-only orgs/org-1/files/ a`]);
      expect(outputs.events).toEqual([`mount /mnt/plana/outputs read-write orgs/org-1/outputs/ a`]);
      const closing = yield* Effect.forkChild(Effect.forEach(fibers, Fiber.interrupt));
      yield* TestClock.adjust(10_000);
      yield* Fiber.join(closing);
    }),
  );

  it.effect("switches writers before draining the previous mount", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `c${attempt}`, "outputs")),
      );
      const fiber = yield* supervise(harness, outputsMount);
      yield* TestClock.adjust(HOUR - 11 * 60_000);
      expect(harness.fetches()).toBe(1);
      yield* TestClock.adjust(2 * 60_000);
      expect(harness.events.slice(1)).toEqual([
        "mount /mnt/plana/outputs read-write orgs/org-1/outputs/ c1",
      ]);
      yield* TestClock.adjust(2 * 60_000);
      expect(harness.events.at(-1)).toBe("unmount c0");
      yield* Fiber.interrupt(fiber);
      expect(harness.events.at(-1)).toBe("unmount c1");
    }),
  );

  it.effect("unmounts when the policy API refuses, and mounts again once it allows", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        attempt === 1
          ? Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 403", denied: true }))
          : Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `c${attempt}`)),
      );
      const fiber = yield* supervise(harness);
      yield* TestClock.adjust(HOUR - 10 * 60_000);
      expect(harness.events.slice(1)).toEqual(["unmount c0"]);
      yield* TestClock.adjust(30_000);
      expect(harness.events.at(-1)).toBe("mount /mnt/plana/files read-only orgs/org-1/files/ c2");
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("keeps the mount through a transient failure until its credentials expire", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        attempt === 0
          ? Effect.succeed(credentialsExpiringAt(HOUR, "c0"))
          : Effect.fail(new SandboxFilesCredentialsError({ detail: "HTTP 503", denied: false })),
      );
      const fiber = yield* supervise(harness);
      yield* TestClock.adjust(HOUR - 60_000);
      expect(harness.events).toHaveLength(1);
      yield* TestClock.adjust(2 * 60_000);
      expect(harness.events.slice(1)).toEqual(["unmount c0"]);
      yield* Fiber.interrupt(fiber);
    }),
  );
});
