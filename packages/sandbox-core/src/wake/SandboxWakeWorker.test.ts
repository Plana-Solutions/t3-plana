import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import {
  EnvironmentWakeRpcError,
  EnvironmentWakeRpcs,
  type SandboxEnsureRequest,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";

import * as DaytonaSandbox from "../daytona/DaytonaSandbox.ts";
import * as SandboxWakeWorker from "./SandboxWakeWorker.ts";

const FAKE_RUNTIME_CONTEXT = {} as Alchemy.BaseRuntimeContext;
const isEnvironmentWakeRpcError = Schema.is(EnvironmentWakeRpcError);

describe("SandboxWakeWorker", () => {
  it.effect(
    "round-trips EnvironmentWakeRpcs over RpcServer <-> RpcClient using DaytonaSandbox",
    () => {
      let resumed = false;
      const ownedSandboxes = [
        {
          id: "daytona-sbx-99",
          status: "paused",
          labels: { "t3.environment_id": "env-sandbox", "t3.user_id": "user-1" },
        },
        {
          id: "missing-sbx",
          status: "paused",
          labels: { "t3.environment_id": "env-missing", "t3.user_id": "user-1" },
        },
      ];
      const fakeCreateSandboxClient = {
        search: (input: DaytonaV2.SearchSandboxesInput | undefined) => {
          const envId = input?.labels?.["t3.environment_id"];
          if (envId === "env-lookup-fails") {
            return Effect.fail({ _tag: "DaytonaUnavailable" });
          }
          return Effect.succeed({
            sandboxes: ownedSandboxes.filter((s) => s.labels["t3.environment_id"] === envId),
          });
        },
        get: (sandboxId: string) => {
          if (sandboxId === "missing-sbx") {
            return Effect.undefined;
          }
          return Effect.succeed({
            sandboxId,
            getSandbox: () =>
              Effect.succeed({
                id: sandboxId,
                status: resumed ? "running" : "paused",
              }),
            resumeSandbox: () =>
              Effect.sync(() => {
                resumed = true;
                return { id: sandboxId, status: "running" };
              }),
          });
        },
      } as unknown as DaytonaV2.CreateSandboxClient;

      const serverLayer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
        Layer.provide(DaytonaSandbox.layer(fakeCreateSandboxClient)),
        Layer.provide(Layer.succeed(Alchemy.RuntimeContext, FAKE_RUNTIME_CONTEXT)),
      );

      return Effect.gen(function* () {
        const httpHandler = yield* SandboxWakeWorker.makeSandboxWakeHttpEffect.pipe(
          Effect.provide(serverLayer),
        );

        const inMemoryHttpClient = HttpClient.make((request) =>
          Effect.gen(function* () {
            const body =
              request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : undefined;
            const webRequest = new Request(request.url, {
              method: request.method,
              headers: request.headers,
              ...(body === undefined ? {} : { body }),
            });
            const serverResponse = yield* httpHandler.pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(webRequest),
              ),
              Effect.scoped,
            );
            return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(serverResponse));
          }),
        );

        const clientProtocol = RpcClient.layerProtocolHttp({
          url: "https://sandbox-wake.internal/rpc",
        }).pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, inMemoryHttpClient)),
          Layer.provide(RpcSerialization.layerNdjson),
        );

        const client = yield* RpcClient.make(EnvironmentWakeRpcs).pipe(
          Effect.provide(clientProtocol),
        );

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-laptop" })).toEqual({
          outcome: "noop",
        });
        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-laptop" }),
        ).toBe(false);

        expect(yield* client.wake({ userId: "user-1", environmentId: "env-lookup-fails" })).toEqual(
          { outcome: "noop" },
        );

        expect(
          yield* client.retainIdleTunnel({ userId: "user-1", environmentId: "env-sandbox" }),
        ).toBe(true);
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "woken",
        });
        expect(yield* client.wake({ userId: "user-1", environmentId: "env-sandbox" })).toEqual({
          outcome: "already_running",
        });

        const missingResult = yield* Effect.result(
          client.wake({ userId: "user-1", environmentId: "env-missing" }),
        );
        expect(Result.isFailure(missingResult)).toBe(true);
        if (Result.isFailure(missingResult)) {
          expect(isEnvironmentWakeRpcError(missingResult.failure)).toBe(true);
          expect(missingResult.failure).toMatchObject({
            environmentId: "env-missing",
            reason: "wake_failed",
          });
        }
      }).pipe(Effect.scoped);
    },
  );
});

const USER_ID = "user_1";
const USER_ENVIRONMENT_ID = sandboxEnvironmentIdForUser(USER_ID);
const PROMPT = {
  verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=ABCD-EFGH",
  userCode: "ABCD-EFGH",
};

/** One Daytona project: sandboxes found by owner and environment labels, names unique. */
const makeEnsureHarness = (options: {
  readonly sandboxes?: ReadonlyArray<{ readonly userId: string; readonly paused?: boolean }>;
  readonly provisioning?: boolean;
  /** The create loses to another call, whose sandbox the search then shows. */
  readonly createConflict?: boolean;
  /** Non-conflict create failure (must fail fast without 5s retry). */
  readonly createQuotaFailure?: boolean;
  /** The sandbox holds a credential, so its process needs no approval. */
  readonly authorized?: boolean;
}) => {
  const sandboxes = new Map(
    (options.sandboxes ?? []).map((sandbox) => [
      sandbox.userId,
      { externalId: `sbx-${sandbox.userId}`, paused: !!sandbox.paused },
    ]),
  );
  const calls: Array<string> = [];
  const daytona = DaytonaSandbox.DaytonaSandbox.of({
    findByEnvironment: (target) =>
      Effect.sync(() => {
        calls.push(`find:${target.userId}`);
        const sandbox = sandboxes.get(target.userId);
        return sandbox !== undefined &&
          target.environmentId === sandboxEnvironmentIdForUser(target.userId)
          ? Option.some(sandbox.externalId)
          : Option.none();
      }),
    create: (request) => {
      const userId = request.labels?.["t3.user_id"] ?? "";
      calls.push(`create:${userId}:${request.environmentId}`);
      if (options.createQuotaFailure) {
        return Effect.fail(
          new DaytonaSandbox.DaytonaSandboxError({
            operation: "create",
            environmentId: request.environmentId,
            cause: new Error("quota exceeded"),
          }),
        );
      }
      sandboxes.set(userId, { externalId: `sbx-${userId}`, paused: false });
      return options.createConflict
        ? Effect.fail(
            new DaytonaSandbox.DaytonaSandboxConflictError({
              environmentId: request.environmentId,
              cause: new Error("conflict"),
            }),
          )
        : Effect.succeed({ externalId: sandboxes.get(userId)!.externalId });
    },
    get: () => Effect.die("unused"),
    wake: (input) => {
      const sandbox = [...sandboxes.values()].find(
        (entry) => entry.externalId === input.externalId,
      )!;
      calls.push(`wake:${input.externalId}`);
      const outcome = sandbox.paused ? ("woken" as const) : ("already_running" as const);
      sandbox.paused = false;
      return Effect.succeed({ outcome });
    },
  });
  const layer = SandboxWakeWorker.layerEnvironmentWakeRpcHandlers.pipe(
    Layer.provide(Layer.succeed(DaytonaSandbox.DaytonaSandbox, daytona)),
    Layer.provide(
      options.provisioning === false
        ? Layer.empty
        : Layer.succeed(
            SandboxWakeWorker.SandboxProvisioner,
            SandboxWakeWorker.SandboxProvisioner.of({
              createRequest: ({ userId, environmentId }) => ({
                environmentId,
                labels: { "t3.user_id": userId },
              }),
              startLink: ({ userId, environmentId, externalId, linked }) => {
                calls.push(
                  `link:${externalId}:${environmentId}:${userId}:${linked ? "linked" : "unlinked"}`,
                );
                return Effect.succeed(
                  options.authorized
                    ? { status: "authorized" as const }
                    : { status: "needs_approval" as const, ...PROMPT },
                );
              },
            }),
          ),
    ),
    Layer.provide(Layer.succeed(Alchemy.RuntimeContext, FAKE_RUNTIME_CONTEXT)),
  );
  const ensure = (request: SandboxEnsureRequest) =>
    EnvironmentWakeRpcs.accessHandler("ensureSandbox").pipe(
      Effect.flatMap((handler) => handler(request, {} as never)),
      Effect.provide(layer),
    );
  return { calls, ensure };
};

describe("SandboxWakeWorker.ensureSandbox", () => {
  const needsApproval = {
    status: "needs_approval",
    environmentId: USER_ENVIRONMENT_ID,
    ...PROMPT,
  };

  it.effect("creates the account's sandbox when it has none and starts the link", () =>
    Effect.gen(function* () {
      // Another account's sandbox is in the same project and stays untouched.
      const { calls, ensure } = makeEnsureHarness({ sandboxes: [{ userId: "user_2" }] });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `find:${USER_ID}`,
        `create:${USER_ID}:${USER_ENVIRONMENT_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("wakes a paused linked sandbox, makes sure its server runs, then answers ready", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({
        sandboxes: [{ userId: USER_ID, paused: true }],
        authorized: true,
      });
      expect(yield* ensure({ userId: USER_ID, linked: true })).toEqual({
        status: "ready",
        environmentId: USER_ENVIRONMENT_ID,
      });
      expect(calls).toEqual([
        `find:${USER_ID}`,
        `wake:sbx-${USER_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:linked`,
      ]);
    }),
  );

  it.effect("asks for approval again when a linked sandbox lost its credential", () =>
    Effect.gen(function* () {
      const { ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }] });
      expect(yield* ensure({ userId: USER_ID, linked: true })).toEqual(needsApproval);
    }),
  );

  it.effect("answers starting while an authorized sandbox is not linked at the relay yet", () =>
    Effect.gen(function* () {
      const { ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }], authorized: true });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual({
        status: "starting",
        environmentId: USER_ENVIRONMENT_ID,
      });
    }),
  );

  it.effect("starts the link again for a sandbox that is not linked", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ sandboxes: [{ userId: USER_ID }] });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `find:${USER_ID}`,
        `wake:sbx-${USER_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("uses the sandbox another call created when its own create conflicts", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ createConflict: true });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual(needsApproval);
      expect(calls).toEqual([
        `find:${USER_ID}`,
        `create:${USER_ID}:${USER_ENVIRONMENT_ID}`,
        `find:${USER_ID}`,
        `link:sbx-${USER_ID}:${USER_ENVIRONMENT_ID}:${USER_ID}:unlinked`,
      ]);
    }),
  );

  it.effect("fails immediately without retrying lookup on non-conflict create errors", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({ createQuotaFailure: true });
      const result = yield* Effect.result(ensure({ userId: USER_ID, linked: false }));
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "SandboxEnsureRpcError",
          environmentId: USER_ENVIRONMENT_ID,
          reason: "create_failed",
        });
        expect(result.failure.detail).toBeUndefined();
      }
      expect(calls).toEqual([`find:${USER_ID}`, `create:${USER_ID}:${USER_ENVIRONMENT_ID}`]);
    }),
  );

  it.effect("answers unavailable and touches nothing when provisioning is off", () =>
    Effect.gen(function* () {
      const { calls, ensure } = makeEnsureHarness({
        provisioning: false,
        sandboxes: [{ userId: USER_ID, paused: true }],
      });
      expect(yield* ensure({ userId: USER_ID, linked: false })).toEqual({
        status: "unavailable",
      });
      expect(calls).toEqual([]);
    }),
  );

  it("derives an environment id that is a valid EnvironmentId", () => {
    expect(EnvironmentId.make(USER_ENVIRONMENT_ID)).toBe(USER_ENVIRONMENT_ID);
  });
});
