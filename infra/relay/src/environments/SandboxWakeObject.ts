import type * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as SandboxWake from "./SandboxWake.ts";

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

export class SandboxWakeObject extends Cloudflare.DurableObject<
  SandboxWakeObject,
  {
    readonly awaitReady: (
      target: SandboxWake.SandboxWakeTarget,
      waitMs: number,
    ) => Call<SandboxWake.SandboxReadiness>;
    readonly ensureUnlinked: (
      userId: string,
      orgId: string,
      linkGrant: string,
    ) => Call<SandboxWake.SandboxUnlinkedEnsureResult>;
    readonly canJoin: (orgId: string) => Call<boolean | null>;
    readonly changeMembership: (change: SandboxWake.MembershipChange) => Call<boolean>;
    readonly getSelectedOrgId: () => Call<string | null>;
    readonly setSelectedOrgId: (orgId: string) => Call<void>;
    readonly clear: () => Call<void>;
  }
>()("SandboxWakeObject") {}

const RESTART_ATTEMPTED_AT_KEY = "restartAttemptedAt";
const SELECTED_ORG_ID_KEY = "selectedOrgId";

export const layer = SandboxWakeObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
    const { options } = yield* RelayPolicyProxy.PolicyBinding;
    return Effect.sync(() => {
      const getSelectedOrgId = () =>
        state.storage
          .get<string>(SELECTED_ORG_ID_KEY)
          .pipe(Effect.map((v) => (typeof v === "string" && v.length > 0 ? v : null)));
      const setSelectedOrgId = (orgId: string) => state.storage.put(SELECTED_ORG_ID_KEY, orgId);

      if (Option.isNone(binding)) {
        return {
          awaitReady: () =>
            Effect.succeed<SandboxWake.SandboxReadiness>({
              status: "failed",
              reason: "wake_failed",
            }),
          ensureUnlinked: () =>
            Effect.succeed<SandboxWake.SandboxUnlinkedEnsureResult>({ status: "unavailable" }),
          canJoin: () => Effect.succeed(null),
          changeMembership: () => Effect.succeed(false),
          getSelectedOrgId,
          setSelectedOrgId,
          clear: () => state.storage.deleteAll(),
        };
      }
      const client = binding.value;
      const access = SandboxWake.makeSandboxAccess({
        liveMembership: (userId) =>
          options
            ? options.resolveMemberships(userId).pipe(
                Effect.map((result) => result.membership),
                Effect.timeout("5 seconds"),
                Effect.orElseSucceed(() => undefined),
              )
            : Effect.undefined,
        read: state.storage.get<SandboxWake.MembershipChange>("membership"),
        write: (change) => state.storage.put("membership", change),
      });
      const stepFailed = (step: "run" | "restart") => (cause: unknown) =>
        new SandboxWake.SandboxWakeStepFailed({ step, cause });
      const waker = SandboxWake.makeSandboxWaker<Alchemy.RuntimeContext>({
        run: (userId) =>
          access
            .whenActive(client.ensureSandbox({ userId, linked: true }))
            .pipe(Effect.asVoid, Effect.mapError(stepFailed("run"))),
        ensureUnlinked: (userId, orgId, linkGrant) =>
          access.whenActive(
            client.ensureSandbox({ userId, orgId, linked: false, linkGrant }),
            orgId,
          ),
        restart: (userId) =>
          access
            .whenActive(client.restartSandbox({ userId }))
            .pipe(Effect.mapError(stepFailed("restart"))),
        serverAnswers: (target) =>
          SandboxWake.serverAnswers(target).pipe(Effect.provide(FetchHttpClient.layer)),
        probeBootPhase: (userId) => client.probeBootPhase(userId),
        restartAttemptedAt: {
          get: state.storage
            .get<number>(RESTART_ATTEMPTED_AT_KEY)
            .pipe(Effect.map((v) => (typeof v === "number" ? v : undefined))),
          set: (atMillis) =>
            atMillis === undefined
              ? state.storage.delete(RESTART_ATTEMPTED_AT_KEY).pipe(Effect.asVoid)
              : state.storage.put(RESTART_ATTEMPTED_AT_KEY, atMillis),
        },
        background: (effect) => state.waitUntil(effect),
      });
      return {
        canJoin: access.canJoin,
        changeMembership: (change: SandboxWake.MembershipChange) =>
          access.changeMembership(
            change,
            waker.clear().pipe(Effect.andThen(client.stopSandbox({ userId: change.userId }))),
          ),
        awaitReady: (target: SandboxWake.SandboxWakeTarget, waitMs: number) =>
          waker.awaitReady(target, Duration.millis(waitMs)).pipe(
            Effect.withSpan("relay.sandbox_wake.await_ready", {
              root: true,
              attributes: { "relay.environment_id": target.environmentId },
            }),
          ),
        ensureUnlinked: (userId: string, orgId: string, linkGrant: string) =>
          state.storage.put(SELECTED_ORG_ID_KEY, orgId).pipe(
            Effect.andThen(waker.ensureUnlinked(userId, orgId, linkGrant)),
            Effect.withSpan("relay.sandbox_wake.ensure_unlinked", {
              root: true,
              attributes: { "relay.user_id": userId, "relay.org_id": orgId },
            }),
          ),
        getSelectedOrgId,
        setSelectedOrgId,
        clear: () =>
          waker
            .clear()
            .pipe(
              Effect.andThen(state.storage.deleteAll()),
              Effect.withSpan("relay.sandbox_wake.clear", { root: true }),
            ),
      };
    });
  }),
);
