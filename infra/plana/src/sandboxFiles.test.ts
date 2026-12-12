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

const credentialsExpiringAt = (ms: number, label: string): SandboxBackupCredentials => ({
  AccessKeyId: "key",
  SecretAccessKey: label,
  Token: `token-${label}`,
  Expiration: DateTime.formatIso(DateTime.makeUnsafe(ms)),
  Bucket: "plana-project-files",
  Endpoint: "https://account.eu.r2.cloudflarestorage.com",
  Prefix: "orgs/org-1/files/",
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
  it.effect("mounts read-only files and read-write outputs under their granted prefix", () =>
    Effect.gen(function* () {
      const files = makeHarness(() => Effect.succeed(credentialsExpiringAt(HOUR, "a")));
      const outputs = makeHarness(() => Effect.succeed(credentialsExpiringAt(HOUR, "a")));
      const fibers = [yield* supervise(files, filesMount), yield* supervise(outputs, outputsMount)];
      expect(files.events).toEqual([`mount /mnt/plana/files read-only orgs/org-1/files/ a`]);
      expect(outputs.events).toEqual([`mount /mnt/plana/outputs read-write orgs/org-1/files/ a`]);
      const closing = yield* Effect.forkChild(Effect.forEach(fibers, Fiber.interrupt));
      yield* TestClock.adjust(10_000);
      yield* Fiber.join(closing);
    }),
  );

  it.effect("replaces the mount with fresh credentials before the old ones expire", () =>
    Effect.gen(function* () {
      const harness = makeHarness((attempt) =>
        Effect.succeed(credentialsExpiringAt(HOUR * (attempt + 1), `c${attempt}`)),
      );
      const fiber = yield* supervise(harness);
      yield* TestClock.adjust(HOUR - 11 * 60_000);
      expect(harness.fetches()).toBe(1);
      yield* TestClock.adjust(2 * 60_000);
      expect(harness.events.slice(1)).toEqual([
        "unmount c0",
        "mount /mnt/plana/files read-only orgs/org-1/files/ c1",
      ]);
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

describe("writable mounts", () => {
  it.effect("stay up long enough for rclone to upload the last write before they are closed", () =>
    Effect.gen(function* () {
      const harness = makeHarness(() => Effect.succeed(credentialsExpiringAt(HOUR, "c0")));
      const fiber = yield* supervise(harness, outputsMount);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* TestClock.adjust(6_000);
      expect(harness.events).toHaveLength(1);
      yield* TestClock.adjust(2_000);
      yield* Fiber.join(interrupting);
      expect(harness.events.at(-1)).toBe("unmount c0");
    }),
  );
});
