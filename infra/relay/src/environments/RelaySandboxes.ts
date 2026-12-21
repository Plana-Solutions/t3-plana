import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentWakeRpcs } from "@t3tools/contracts/sandbox";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Stream from "effect/Stream";

import { optionalNonEmptyRedacted } from "@t3tools/shared/planaOptionalConfig";
import { isPreviewStage } from "../previewStages.ts";
import { RelaySandboxEnsureDeadLetterQueue, RelaySandboxEnsureQueue } from "../queues.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as SandboxEnsureQueue from "./SandboxEnsureQueue.ts";
import * as SandboxWake from "./SandboxWake.ts";
import * as SandboxWakeObject from "./SandboxWakeObject.ts";

const makeWorkerClient = Effect.fn("RelaySandboxes.makeWorkerClient")(function* (
  workerName: string,
  stackEnv: string,
  runtimeContext: Alchemy.BaseRuntimeContext,
) {
  const stack = yield* Config.option(Config.NonEmptyString(stackEnv));
  if (Option.isNone(stack)) return Option.none<HttpClient.HttpClient>();
  const fetchWorker = yield* Cloudflare.Workers.Fetch(
    yield* Cloudflare.Worker.ref(workerName, { stack: stack.value }),
  );
  return Option.some(
    HttpClient.make((request) =>
      fetchWorker(request).pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
      ),
    ),
  );
});

const layerWakeBinding = Layer.effect(
  EnvironmentWakeClient.SandboxWakeBinding,
  Effect.gen(function* () {
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const clientOpt = yield* makeWorkerClient(
      "SandboxWake",
      "RELAY_SANDBOX_WAKE_STACK",
      runtimeContext,
    );
    if (Option.isNone(clientOpt)) return Option.none();
    const protocol = RpcClient.layerProtocolHttp({ url: "http://sandbox-wake/" }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, clientOpt.value)),
    );
    // Fresh client per call: Cloudflare refuses I/O objects made during another request.
    const call = <A, E>(
      use: (client: EnvironmentWakeClient.EnvironmentWakeRpcClient) => Effect.Effect<A, E>,
    ) =>
      RpcClient.make(EnvironmentWakeRpcs).pipe(
        Effect.flatMap(use),
        Effect.provide(protocol),
        Effect.scoped,
      );
    return Option.some(
      EnvironmentWakeClient.makeRpc({
        retainIdleTunnel: (t) => call((c) => c.retainIdleTunnel(t)),
        ensureSandbox: (r) => call((c) => c.ensureSandbox(r)),
        restartSandbox: (r) => call((c) => c.restartSandbox(r)),
        stopSandbox: (r) => call((c) => c.stopSandbox(r)),
        deleteSandbox: (r) => call((c) => c.deleteSandbox(r)),
        keepSandboxAwake: (r) => call((c) => c.keepSandboxAwake(r)),
        probeBootPhase: (r) => call((c) => c.probeBootPhase?.(r) ?? Effect.succeed(null)),
      }),
    );
  }).pipe(Effect.orDie),
);

const layerPolicyBinding = Layer.effect(
  RelayPolicyProxy.PolicyBinding,
  Effect.gen(function* () {
    const policyClientOption = yield* makeWorkerClient(
      "PlanaPolicyApi",
      "RELAY_POLICY_STACK",
      yield* Cloudflare.Worker,
    );
    const { stage } = yield* Alchemy.Stack;
    const keyName = isPreviewStage(stage)
      ? "PLANA_PREVIEW_POLICY_SIGNING_KEY"
      : "PLANA_POLICY_SIGNING_KEY";
    const signingKey = yield* optionalNonEmptyRedacted(keyName);
    if (Option.isNone(policyClientOption) || Option.isNone(signingKey)) {
      return { client: policyClientOption, options: undefined };
    }
    const policyClient = policyClientOption.value;
    const policyBaseUrl = "http://plana-policy/";
    const resolveMemberships = RelayPolicyProxy.makeOrgMembershipsResolver({
      policyToken: signingKey.value,
      policyBaseUrl,
      policyClient,
    });
    return {
      client: policyClientOption,
      options: {
        surveyId: Option.getOrUndefined(
          yield* Config.option(Config.String("PLANA_POSTHOG_SURVEY_ID")),
        ),
        projectToken: Option.getOrUndefined(
          yield* Config.option(Config.Redacted("PLANA_POSTHOG_PROJECT_TOKEN")),
        ),
        policySigningKey: signingKey.value,
        policyBaseUrl,
        policyClient,
        resolveMemberships,
      },
    };
  }).pipe(Effect.orDie),
);

// Built once per isolate: `fetch` rebuilds its layers per request, which would empty the org cache.
const makePolicyProxyLayer = Effect.fnUntraced(function* (
  runtimeContext: Alchemy.BaseRuntimeContext,
  wakeObjects: Effect.Success<typeof SandboxWakeObject.SandboxWakeObject>,
  options: RelayPolicyProxy.PolicyBinding["Service"]["options"],
) {
  if (!options) return RelayPolicyProxy.layerNoop;
  return Layer.succeed(
    RelayPolicyProxy.RelayPolicyProxy,
    yield* RelayPolicyProxy.makeLive({
      ...options,
      resolveOrgId: Effect.fn("RelaySandboxes.resolveOrgId")(function* (userId: string) {
        const [selected, memberships] = yield* Effect.all(
          [
            wakeObjects
              .getByName(userId)
              .getSelectedOrgId()
              .pipe(
                Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
                Effect.orElseSucceed(() => null),
              ),
            options.resolveMemberships(userId).pipe(Effect.map((result) => result.organizationIds)),
          ],
          { concurrency: 2 },
        );
        if (memberships.length === 0) return null;
        return selected !== null && memberships.includes(selected)
          ? selected
          : (memberships[0] ?? null);
      }),
    }),
  );
});

export const layerBindings = SandboxWakeObject.layer.pipe(
  Layer.provideMerge(layerWakeBinding),
  Layer.provideMerge(layerPolicyBinding),
  Layer.provideMerge(Cloudflare.Workers.FetchBinding),
);

type EnsureQueueServices = Effect.Services<ReturnType<typeof SandboxEnsureQueue.processMessage>>;

export const make = Effect.fnUntraced(function* (runtimeContext: Alchemy.BaseRuntimeContext) {
  const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
  const wakeObjects = yield* SandboxWakeObject.SandboxWakeObject;
  const { client: policyClient, options } = yield* RelayPolicyProxy.PolicyBinding;
  const policyProxyLayer = yield* makePolicyProxyLayer(runtimeContext, wakeObjects, options);
  if (Option.isNone(binding)) {
    return {
      layer: Layer.mergeAll(
        EnvironmentWakeClient.layerNoop,
        SandboxWake.layerNoop,
        SandboxEnsureQueue.layerNoop,
        policyProxyLayer,
      ),
      policyClient,
      consumeEnsureQueue: <E, R>(_services: Layer.Layer<EnsureQueueServices, E, R>) => Effect.void,
    };
  }
  const queue = yield* RelaySandboxEnsureQueue;
  const deadLetterQueue = yield* RelaySandboxEnsureDeadLetterQueue;
  const sender = yield* Cloudflare.Queues.WriteQueue(queue);

  const callObj = <A>(
    userId: string,
    call: (
      obj: ReturnType<typeof wakeObjects.getByName>,
    ) => Effect.Effect<A, never, Alchemy.RuntimeContext>,
    warnMessage: string,
    fallback: A,
  ) =>
    call(wakeObjects.getByName(userId)).pipe(
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.catchCause((cause) =>
        Effect.logWarning(warnMessage, { cause }).pipe(Effect.as(fallback)),
      ),
    );

  const layer = Layer.mergeAll(
    policyProxyLayer,
    Layer.succeed(EnvironmentWakeClient.EnvironmentWakeClient, binding.value),
    Layer.succeed(SandboxWake.SandboxWake, {
      awaitReady: Effect.fn("SandboxWake.awaitReady")((target, wait) =>
        callObj(
          target.userId,
          (o) => o.awaitReady(target, Duration.toMillis(wait)),
          "Sandbox wake object call failed",
          { status: "failed" as const, reason: "wake_failed" as const },
        ),
      ),
      ensureUnlinked: Effect.fn("SandboxWake.ensureUnlinked")(function* ({
        userId,
        orgId,
        linkGrant,
      }) {
        const result = yield* callObj<SandboxWake.SandboxUnlinkedEnsureResult>(
          userId,
          (o) => o.ensureUnlinked(userId, orgId, linkGrant),
          "Sandbox wake object unlinked ensure failed",
          { status: "failed", reason: "ensure_failed" },
        );
        if (result.status === "failed") {
          return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: result.reason });
        }
        return result;
      }),
      canJoin: Effect.fn("SandboxWake.canJoin")((userId, orgId) =>
        callObj(userId, (o) => o.canJoin(orgId), "Sandbox membership check failed", null),
      ),
      changeMembership: Effect.fn("SandboxWake.changeMembership")((change) =>
        callObj(
          change.userId,
          (o) => o.changeMembership(change),
          "Sandbox membership update failed",
          false,
        ),
      ),
      setSelectedOrgId: Effect.fn("SandboxWake.setSelectedOrgId")((userId, orgId) =>
        callObj(
          userId,
          (o) => o.setSelectedOrgId(orgId),
          "Sandbox setSelectedOrgId failed",
          undefined,
        ),
      ),
      clear: Effect.fn("SandboxWake.clear")((userId) =>
        callObj(userId, (o) => o.clear(), "Sandbox wake object clear failed", undefined),
      ),
    }),
    Layer.succeed(SandboxEnsureQueue.SandboxEnsureQueue, {
      send: Effect.fn("SandboxEnsureQueue.send")(
        function* (job) {
          return yield* sender.send(job);
        },
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      ),
    }),
  );

  const consumeEnsureQueue = <E, R>(services: Layer.Layer<EnsureQueueServices, E, R>) =>
    Cloudflare.Queues.consumeQueueMessages<unknown>(
      queue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.sandbox_ensure_queue.process_batch"),
          Stream.mapEffect(SandboxEnsureQueue.processMessage, { concurrency: "unbounded" }),
          Stream.runDrain,
          Effect.provide(services),
        ),
    );

  return { layer, policyClient, consumeEnsureQueue };
});
