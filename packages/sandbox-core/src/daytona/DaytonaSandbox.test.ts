import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as DaytonaSandbox from "./DaytonaSandbox.ts";

const ENV_ID = EnvironmentId.make("env-daytona-1");
const EXTERNAL_ID = "daytona-sbx-42";
const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;

function makeSandboxHandle(
  sandboxId: string,
  overrides: {
    readonly regionId?: string;
    readonly getSandbox?: (input?: {
      readonly wait?: string;
      readonly timeout_ms?: number;
    }) => Effect.Effect<
      {
        readonly id: string;
        readonly status: string;
        readonly region_id?: string;
        readonly updated_at?: string;
      },
      unknown
    >;
    readonly resumeSandbox?: () => Effect.Effect<
      { readonly id: string; readonly status: string },
      unknown
    >;
    readonly startSandbox?: () => Effect.Effect<
      { readonly id: string; readonly status: string },
      unknown
    >;
  } = {},
): DaytonaV2.ScopedDaytonaV2Sandbox {
  return {
    sandboxId,
    name: sandboxId,
    regionId: overrides.regionId ?? "us-east-ash-1",
    toolboxProxyUrl: undefined,
    getSandbox:
      overrides.getSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
    resumeSandbox:
      overrides.resumeSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
    startSandbox:
      overrides.startSandbox ?? (() => Effect.succeed({ id: sandboxId, status: "running" })),
  } as unknown as DaytonaV2.ScopedDaytonaV2Sandbox;
}

function makeFakeCreateSandboxClient(overrides: {
  readonly create?: (
    input?: DaytonaV2.CreateSandboxInput,
  ) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox, unknown>;
  readonly get?: (
    sandboxId: string,
  ) => Effect.Effect<DaytonaV2.ScopedDaytonaV2Sandbox | undefined, unknown>;
  readonly search?: (input: DaytonaV2.SearchSandboxesInput | undefined) => Effect.Effect<
    {
      readonly sandboxes: ReadonlyArray<{
        readonly id: string;
        readonly status: string;
        readonly labels?: Readonly<Record<string, string>>;
      }>;
    },
    unknown
  >;
}): DaytonaV2.CreateSandboxClient {
  return {
    create: overrides.create ?? (() => Effect.die("unused create")),
    createMacos: () => Effect.die("unused createMacos"),
    createFromSnapshot: () => Effect.die("unused createFromSnapshot"),
    get: overrides.get ?? (() => Effect.die("unused get")),
    list: () => Effect.die("unused list"),
    search: overrides.search ?? (() => Effect.die("unused search")),
    waitMany: () => Effect.die("unused waitMany"),
    connectEvents: () => Effect.die("unused connectEvents"),
    delete: () => Effect.die("unused delete"),
  } as unknown as DaytonaV2.CreateSandboxClient;
}

function layerSandboxTest(
  client: DaytonaV2.CreateSandboxClient,
  options: Partial<DaytonaSandbox.DaytonaSandboxOptions> = {},
) {
  return DaytonaSandbox.layer(client, options).pipe(
    Layer.provideMerge(Layer.succeed(Alchemy.RuntimeContext, FAKE_RUNTIME_CONTEXT)),
  );
}

describe("DaytonaSandbox", () => {
  it.effect(
    "finds the live sandbox labelled with the environment id and the calling account",
    () => {
      const target = { userId: "user-1", environmentId: "env-sandbox" };
      const ownedLabels = { "t3.environment_id": "env-sandbox", "t3.user_id": "user-1" };
      const searches: Array<DaytonaV2.SearchSandboxesInput | undefined> = [];
      const client = makeFakeCreateSandboxClient({
        search: (input) => {
          searches.push(input);
          return Effect.succeed({
            sandboxes: [
              { id: "sbx-old", status: "deleted", labels: ownedLabels },
              {
                id: "sbx-victim",
                status: "paused",
                labels: { "t3.environment_id": "env-sandbox", "t3.user_id": "user-2" },
              },
              {
                id: "sbx-unowned",
                status: "paused",
                labels: { "t3.environment_id": "env-sandbox" },
              },
              { id: "sbx-live", status: "paused", labels: ownedLabels },
            ],
          });
        },
      });

      return Effect.gen(function* () {
        const daytona = yield* DaytonaSandbox.DaytonaSandbox;
        expect(yield* daytona.findByEnvironment(target)).toEqual(Option.some("sbx-live"));
        expect(searches).toEqual([{ labels: ownedLabels }]);
      }).pipe(Effect.provide(layerSandboxTest(client)));
    },
  );

  it.effect("returns none for an environment with no live sandbox and maps lookup failures", () =>
    Effect.gen(function* () {
      const emptyClient = makeFakeCreateSandboxClient({
        search: () =>
          Effect.succeed({
            sandboxes: [
              {
                id: "sbx-gone",
                status: "lost",
                labels: { "t3.environment_id": "env-sandbox", "t3.user_id": "user-1" },
              },
            ],
          }),
      });
      const failingClient = makeFakeCreateSandboxClient({
        search: () => Effect.fail({ _tag: "DaytonaUnavailable" }),
      });

      const found = yield* Effect.gen(function* () {
        const daytona = yield* DaytonaSandbox.DaytonaSandbox;
        return yield* daytona.findByEnvironment({
          userId: "user-1",
          environmentId: "env-sandbox",
        });
      }).pipe(Effect.provide(layerSandboxTest(emptyClient)));
      expect(found).toEqual(Option.none());

      const failed = yield* Effect.gen(function* () {
        const daytona = yield* DaytonaSandbox.DaytonaSandbox;
        return yield* Effect.result(
          daytona.findByEnvironment({ userId: "user-1", environmentId: "env-sandbox" }),
        );
      }).pipe(Effect.provide(layerSandboxTest(failingClient)));
      expect(Result.isFailure(failed) && failed.failure._tag).toBe("DaytonaSandboxError");
    }),
  );

  it.effect(
    "creates private, persistent, pause-on-idle sandboxes and classifies Conflict errors",
    () => {
      const received: Array<DaytonaV2.CreateSandboxInput | undefined> = [];
      const client = makeFakeCreateSandboxClient({
        create: (input) =>
          Effect.sync(() => {
            received.push(input);
            return makeSandboxHandle("daytona-sbx-new", {
              regionId: input?.region_id ?? "us-east-ash-1",
            });
          }),
      });

      const conflictClient = makeFakeCreateSandboxClient({
        create: () => Effect.fail({ _tag: "Conflict", message: "already exists" }),
      });

      return Effect.gen(function* () {
        const created = yield* Effect.gen(function* () {
          const daytona = yield* DaytonaSandbox.DaytonaSandbox;
          return yield* daytona.create({
            environmentId: ENV_ID,
            labels: { org: "acme", "t3.user_id": "user-1" },
          });
        }).pipe(Effect.provide(layerSandboxTest(client)));

        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          name: "env-daytona-1",
          region_id: "us-east-ash-1",
          ports: [],
          persistent: true,
          lifecycle_policy: {
            idle_expiry_seconds: DaytonaSandbox.DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
            on_idle_timeout: "pause",
            on_timeout: "pause",
            timeout_seconds: DaytonaSandbox.DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
            wake_on_request: false,
          },
          labels: {
            org: "acme",
            "t3.user_id": "user-1",
            "t3.environment_id": "env-daytona-1",
          },
        });
        expect(created).toEqual({ externalId: "daytona-sbx-new" });

        const conflict = yield* Effect.gen(function* () {
          const daytona = yield* DaytonaSandbox.DaytonaSandbox;
          return yield* Effect.result(daytona.create({ environmentId: ENV_ID }));
        }).pipe(Effect.provide(layerSandboxTest(conflictClient)));

        expect(Result.isFailure(conflict)).toBe(true);
        if (Result.isFailure(conflict)) {
          expect(DaytonaSandbox.isDaytonaSandboxConflictError(conflict.failure)).toBe(true);
        }
      });
    },
  );

  it.effect("returns already_running on wake without issuing resume or start", () => {
    let resumeCalls = 0;
    let startCalls = 0;
    const handle = makeSandboxHandle(EXTERNAL_ID, {
      getSandbox: () => Effect.succeed({ id: EXTERNAL_ID, status: "running" }),
      resumeSandbox: () =>
        Effect.sync(() => {
          resumeCalls += 1;
          return { id: EXTERNAL_ID, status: "running" };
        }),
      startSandbox: () =>
        Effect.sync(() => {
          startCalls += 1;
          return { id: EXTERNAL_ID, status: "running" };
        }),
    });
    const client = makeFakeCreateSandboxClient({ get: () => Effect.succeed(handle) });

    return Effect.gen(function* () {
      const daytona = yield* DaytonaSandbox.DaytonaSandbox;
      const result = yield* daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID });
      expect(result).toEqual({ outcome: "already_running" });
      expect(resumeCalls).toBe(0);
      expect(startCalls).toBe(0);
    }).pipe(Effect.provide(layerSandboxTest(client)));
  });

  it.effect("resumes a paused sandbox and waits until running", () => {
    const statuses: Array<DaytonaSandbox.DaytonaV2SandboxStatus> = ["paused", "booting", "running"];
    let getCalls = 0;
    let resumeCalls = 0;
    const seenWaitOptions: Array<
      { readonly wait?: string; readonly timeout_ms?: number } | undefined
    > = [];
    const handle = makeSandboxHandle(EXTERNAL_ID, {
      getSandbox: (options) =>
        Effect.sync(() => {
          seenWaitOptions.push(options);
          const status = statuses[Math.min(getCalls, statuses.length - 1)]!;
          getCalls += 1;
          return { id: EXTERNAL_ID, status };
        }),
      resumeSandbox: () =>
        Effect.sync(() => {
          resumeCalls += 1;
          return { id: EXTERNAL_ID, status: "booting" };
        }),
    });
    const client = makeFakeCreateSandboxClient({ get: () => Effect.succeed(handle) });

    return Effect.gen(function* () {
      const daytona = yield* DaytonaSandbox.DaytonaSandbox;
      const fiber = yield* Effect.forkChild(
        daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID }),
      );
      yield* TestClock.adjust("200 millis");
      const result = yield* Fiber.join(fiber);

      expect(resumeCalls).toBe(1);
      expect(getCalls).toBe(3);
      expect(seenWaitOptions[0]).toBeUndefined();
      expect(seenWaitOptions[1]).toEqual({ wait: "running", timeout_ms: 30_000 });
      expect(result).toEqual({ outcome: "woken" });
    }).pipe(Effect.provide(layerSandboxTest(client, { wakePollIntervalMs: 200 })));
  });

  it.effect("starts a stopped sandbox and waits for pausing sandboxes before resuming", () => {
    let startCalls = 0;
    const stoppedClient = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(EXTERNAL_ID, {
            getSandbox: () => Effect.succeed({ id: EXTERNAL_ID, status: "stopped" }),
            startSandbox: () =>
              Effect.sync(() => {
                startCalls += 1;
                return { id: EXTERNAL_ID, status: "running" };
              }),
          }),
        ),
    });

    const pausingStatuses: Array<DaytonaSandbox.DaytonaV2SandboxStatus> = ["pausing", "paused"];
    let pausingGetCalls = 0;
    let pausingResumeCalls = 0;
    const pausingClient = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(EXTERNAL_ID, {
            getSandbox: () =>
              Effect.sync(() => {
                const status =
                  pausingStatuses[Math.min(pausingGetCalls, pausingStatuses.length - 1)]!;
                pausingGetCalls += 1;
                return { id: EXTERNAL_ID, status };
              }),
            resumeSandbox: () =>
              Effect.sync(() => {
                pausingResumeCalls += 1;
                return { id: EXTERNAL_ID, status: "running" };
              }),
          }),
        ),
    });

    return Effect.gen(function* () {
      const started = yield* Effect.gen(function* () {
        const daytona = yield* DaytonaSandbox.DaytonaSandbox;
        return yield* daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID });
      }).pipe(Effect.provide(layerSandboxTest(stoppedClient)));
      expect(startCalls).toBe(1);
      expect(started.outcome).toBe("woken");

      const resumedFiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          const daytona = yield* DaytonaSandbox.DaytonaSandbox;
          return yield* daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID });
        }).pipe(Effect.provide(layerSandboxTest(pausingClient, { wakePollIntervalMs: 200 }))),
      );
      yield* TestClock.adjust("200 millis");
      const resumed = yield* Fiber.join(resumedFiber);
      expect(pausingResumeCalls).toBe(1);
      expect(resumed.outcome).toBe("woken");
    });
  });

  it.effect("fails wake with timeout when the read before the resume stalls", () => {
    const client = makeFakeCreateSandboxClient({ get: () => Effect.never });

    return Effect.gen(function* () {
      const daytona = yield* DaytonaSandbox.DaytonaSandbox;
      const fiber = yield* Effect.forkChild(
        Effect.result(
          daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID, timeoutMs: 500 }),
        ),
      );
      yield* TestClock.adjust("500 millis");
      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result) && result.failure).toMatchObject({ reason: "timeout" });
    }).pipe(Effect.provide(layerSandboxTest(client)));
  });

  it.effect("fails wake with timeout when sandbox never reaches running", () => {
    const client = makeFakeCreateSandboxClient({
      get: () =>
        Effect.succeed(
          makeSandboxHandle(EXTERNAL_ID, {
            getSandbox: () => Effect.succeed({ id: EXTERNAL_ID, status: "paused" }),
            resumeSandbox: () => Effect.succeed({ id: EXTERNAL_ID, status: "booting" }),
          }),
        ),
    });

    return Effect.gen(function* () {
      const daytona = yield* DaytonaSandbox.DaytonaSandbox;
      const fiber = yield* Effect.forkChild(
        Effect.result(
          daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID, timeoutMs: 500 }),
        ),
      );
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("200 millis");
      const result = yield* Fiber.join(fiber);

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(DaytonaSandbox.isDaytonaSandboxWakeError(result.failure)).toBe(true);
        expect(result.failure).toMatchObject({ reason: "timeout" });
      }
    }).pipe(Effect.provide(layerSandboxTest(client, { wakePollIntervalMs: 200 })));
  });

  it.effect(
    "fails wake with invalid_state for failed sandboxes and DaytonaSandboxNotFoundError on NotFound/Gone/missing",
    () => {
      const failedClient = makeFakeCreateSandboxClient({
        get: () =>
          Effect.succeed(
            makeSandboxHandle(EXTERNAL_ID, {
              getSandbox: () => Effect.succeed({ id: EXTERNAL_ID, status: "failed" }),
            }),
          ),
      });
      const missingClient = makeFakeCreateSandboxClient({
        get: () => Effect.undefined,
      });
      const notFoundTagClient = makeFakeCreateSandboxClient({
        get: () =>
          Effect.succeed(
            makeSandboxHandle(EXTERNAL_ID, {
              getSandbox: () => Effect.fail({ _tag: "NotFound", message: "not found" }),
            }),
          ),
      });
      const goneTagClient = makeFakeCreateSandboxClient({
        get: () =>
          Effect.succeed(
            makeSandboxHandle(EXTERNAL_ID, {
              getSandbox: () => Effect.fail({ _tag: "Gone", message: "gone" }),
            }),
          ),
      });

      return Effect.gen(function* () {
        const invalidState = yield* Effect.gen(function* () {
          const daytona = yield* DaytonaSandbox.DaytonaSandbox;
          return yield* Effect.result(
            daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID }),
          );
        }).pipe(Effect.provide(layerSandboxTest(failedClient)));

        expect(Result.isFailure(invalidState)).toBe(true);
        if (Result.isFailure(invalidState)) {
          expect(DaytonaSandbox.isDaytonaSandboxWakeError(invalidState.failure)).toBe(true);
          expect(invalidState.failure).toMatchObject({ reason: "invalid_state" });
        }

        for (const client of [missingClient, notFoundTagClient, goneTagClient]) {
          const missing = yield* Effect.gen(function* () {
            const daytona = yield* DaytonaSandbox.DaytonaSandbox;
            return yield* Effect.result(
              daytona.wake({ environmentId: ENV_ID, externalId: EXTERNAL_ID }),
            );
          }).pipe(Effect.provide(layerSandboxTest(client)));

          expect(Result.isFailure(missing)).toBe(true);
          if (Result.isFailure(missing)) {
            expect(DaytonaSandbox.isDaytonaSandboxNotFoundError(missing.failure)).toBe(true);
          }
        }
      });
    },
  );
});
