import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentWakeRpcs } from "@t3tools/contracts/sandbox";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Stream from "effect/Stream";

import { RelaySandboxEnsureDeadLetterQueue, RelaySandboxEnsureQueue } from "../queues.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as SandboxEnsureQueue from "./SandboxEnsureQueue.ts";
import * as SandboxWake from "./SandboxWake.ts";
import * as SandboxWakeObject from "./SandboxWakeObject.ts";

/**
 * Binds the `SandboxWake` RPC Worker another stack deploys (see `infra/plana/sandboxWake.run.ts`).
 * `Cloudflare.RpcWorker.bind` needs the Worker class in this stack, so this builds the same
 * per-call client over a service binding to a Worker reference.
 */
const layerWakeBinding = Layer.effect(
  EnvironmentWakeClient.SandboxWakeBinding,
  Effect.gen(function* () {
    const stack = yield* Config.option(Config.NonEmptyString("RELAY_SANDBOX_WAKE_STACK"));
    if (Option.isNone(stack)) return Option.none();
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const fetchWakeWorker = yield* Cloudflare.Workers.Fetch(
      yield* Cloudflare.Worker.ref("SandboxWake", { stack: stack.value }),
    );
    const protocol = RpcClient.layerProtocolHttp({ url: "http://sandbox-wake/" }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            fetchWakeWorker(request).pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
            ),
          ),
        ),
      ),
    );
    // A fresh client per call: Cloudflare refuses I/O objects made during another request.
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
        retainIdleTunnel: (target) => call((client) => client.retainIdleTunnel(target)),
        ensureSandbox: (request) => call((client) => client.ensureSandbox(request)),
        restartSandbox: (request) => call((client) => client.restartSandbox(request)),
        deleteSandbox: (request) => call((client) => client.deleteSandbox(request)),
        keepSandboxAwake: (request) => call((client) => client.keepSandboxAwake(request)),
        probeBootPhase: (request) =>
          call((client) => client.probeBootPhase?.(request) ?? Effect.succeed(null)),
      }),
    );
  }).pipe(Effect.orDie),
);

/**
 * Binds `PlanaPolicyApi` via Worker service binding when `RELAY_POLICY_STACK` is set.
 * Shared by BetterAuth JWKS fetching (avoids Cloudflare same-zone subrequest routing) and
 * relay-vouched `GET /v1/host/policy`.
 */
const makePolicyClient = Effect.fn("RelaySandboxes.makePolicyClient")(function* (
  runtimeContext: Alchemy.BaseRuntimeContext,
) {
  const stack = yield* Config.option(Config.NonEmptyString("RELAY_POLICY_STACK"));
  if (Option.isNone(stack)) {
    return Option.none<HttpClient.HttpClient>();
  }
  const fetchPolicyWorker = yield* Cloudflare.Workers.Fetch(
    yield* Cloudflare.Worker.ref("PlanaPolicyApi", { stack: stack.value }),
  );
  return Option.some(
    HttpClient.make((request) =>
      fetchPolicyWorker(request).pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
        Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
      ),
    ),
  );
});

/**
 * Enables relay-vouched `GET /v1/host/policy` when both the `PlanaPolicyApi` service binding
 * and `PLANA_POLICY_SIGNING_KEY` are configured.
 */
export const makePolicyProxyLayer = Effect.fn("RelaySandboxes.makePolicyProxyLayer")(function* (
  runtimeContext: Alchemy.BaseRuntimeContext,
  wakeObjects: Effect.Success<typeof SandboxWakeObject.SandboxWakeObject>,
  policyClientOption: Option.Option<HttpClient.HttpClient>,
) {
  const signingKey = Option.filter(
    yield* Config.option(Config.Redacted("PLANA_POLICY_SIGNING_KEY")),
    (value) => Redacted.value(value).trim().length > 0,
  );
  if (Option.isNone(policyClientOption) || Option.isNone(signingKey)) {
    return RelayPolicyProxy.layerNoop;
  }
  const policyClient = policyClientOption.value;
  const policyBaseUrl = "http://plana-policy/";
  const resolveMemberships = RelayPolicyProxy.makeOrgMembershipsResolver({
    policyToken: signingKey.value,
    policyBaseUrl,
    policyClient,
  });
  return Layer.succeed(
    RelayPolicyProxy.RelayPolicyProxy,
    RelayPolicyProxy.makeLive({
      policySigningKey: signingKey.value,
      policyBaseUrl,
      policyClient,
      resolveOrgId: Effect.fn("RelaySandboxes.resolveOrgId")(function* (userId: string) {
        // Always verify current memberships (30s cache in RelayPolicyProxy) so former
        // members cannot keep reading policies via a stale selectedOrgId.
        const [selected, memberships] = yield* Effect.all(
          [
            wakeObjects
              .getByName(userId)
              .getSelectedOrgId()
              .pipe(
                Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
                Effect.orElseSucceed(() => null),
              ),
            resolveMemberships(userId),
          ],
          { concurrency: 2 },
        );
        if (memberships.length === 0) return null;
        if (selected !== null && memberships.includes(selected)) return selected;
        return memberships[0] ?? null;
      }),
    }),
  );
});

/** The bindings `make` and the wake objects use: the wake Worker and the objects' namespace. */
export const layerBindings = SandboxWakeObject.layer.pipe(
  Layer.provideMerge(layerWakeBinding),
  Layer.provideMerge(Cloudflare.Workers.FetchBinding),
);

type EnsureQueueServices = Effect.Services<ReturnType<typeof SandboxEnsureQueue.processMessage>>;

/**
 * Everything a relay adds to run account sandboxes. Without `RELAY_SANDBOX_WAKE_STACK` it gives
 * the no-op services and declares no queue.
 */
export const make = Effect.fnUntraced(function* (runtimeContext: Alchemy.BaseRuntimeContext) {
  const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
  const wakeObjects = yield* SandboxWakeObject.SandboxWakeObject;
  const policyClient = yield* makePolicyClient(runtimeContext);
  const policyProxyLayer = yield* makePolicyProxyLayer(runtimeContext, wakeObjects, policyClient);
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

  const layer = Layer.mergeAll(
    policyProxyLayer,
    Layer.succeed(EnvironmentWakeClient.EnvironmentWakeClient, binding.value),
    Layer.succeed(SandboxWake.SandboxWake, {
      awaitReady: Effect.fn("SandboxWake.awaitReady")(function (target, wait) {
        return wakeObjects
          .getByName(target.userId)
          .awaitReady(target, Duration.toMillis(wait))
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object call failed", { cause }).pipe(
                Effect.as({ status: "failed" as const, reason: "wake_failed" as const }),
              ),
            ),
          );
      }),
      ensureUnlinked: Effect.fn("SandboxWake.ensureUnlinked")(function* ({
        userId,
        orgId,
        linkGrant,
      }) {
        const result = yield* wakeObjects
          .getByName(userId)
          .ensureUnlinked(userId, orgId, linkGrant)
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object unlinked ensure failed", { cause }).pipe(
                Effect.as<SandboxWake.SandboxUnlinkedEnsureResult>({
                  status: "failed",
                  reason: "ensure_failed",
                }),
              ),
            ),
          );
        if (result.status === "failed") {
          return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: result.reason });
        }
        return result;
      }),
      setSelectedOrgId: Effect.fn("SandboxWake.setSelectedOrgId")(function (userId, orgId) {
        return wakeObjects
          .getByName(userId)
          .setSelectedOrgId(orgId)
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox setSelectedOrgId failed", { cause }),
            ),
          );
      }),
      clear: Effect.fn("SandboxWake.clear")(function (userId) {
        return wakeObjects
          .getByName(userId)
          .clear()
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object clear failed", { userId, cause }),
            ),
          );
      }),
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
          // Each ensure can wait up to a minute, so one slow sandbox must not hold the batch.
          Stream.mapEffect(SandboxEnsureQueue.processMessage, { concurrency: "unbounded" }),
          Stream.runDrain,
          Effect.provide(services),
        ),
    );

  return { layer, policyClient, consumeEnsureQueue };
});
