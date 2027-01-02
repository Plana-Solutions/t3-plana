import * as Workers from "@distilled.cloud/cloudflare/workers";
import { orgPolicyPath } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";
import * as Response from "effect/http/HttpClientResponse";

import { policyWorkerName } from "./policyOrigin.ts";

class PolicyRolloutError extends Schema.TaggedError<
  PolicyRolloutError,
  { readonly brand: unique symbol }
>()("PolicyRolloutError", { message: Schema.String }) {}

const healthy = Response.schemaBodyJson(Schema.Struct({ ok: Schema.Literal(true) }));
const unauthorized = Response.schemaBodyJson(
  Schema.Struct({ error: Schema.Literal("Unauthorized") }),
);

const script = policyWorkerName("dev");
class VersionPending extends Schema.TaggedError<
  VersionPending,
  { readonly brand: unique symbol }
>()("VersionPending", { message: Schema.String }) {}
export const checkPolicy = Effect.fn("Plana.checkPolicy")(function* (
  origin: string,
  versionId?: string,
) {
  const get = Effect.fn(function* (path: string) {
    const response = yield* HttpClient.get(new URL(path, origin), {
      headers: versionId
        ? { "Cloudflare-Workers-Version-Overrides": `${script}="${versionId}"` }
        : {},
    });
    if (versionId && response.headers["x-plana-version"] !== versionId)
      return yield* new VersionPending({
        message: "Cloudflare has not routed the probe to the candidate",
      });
    return response;
  });
  const health = yield* get("/health");
  if (health.status !== 200)
    return yield* new PolicyRolloutError({ message: `Policy health returned ${health.status}` });
  yield* healthy(health);
  const policy = yield* get(orgPolicyPath("deployment-check"));
  if (policy.status !== 401)
    return yield* new PolicyRolloutError({
      message: `Policy route returned ${policy.status}, expected 401`,
    });
  yield* unauthorized(policy);
});

export const promoteDevPolicy = Effect.fn("Plana.promoteDevPolicy")(function* (input: {
  accountId: string;
  scriptName: string;
  versionId: string | undefined;
  urls: readonly string[];
}) {
  const { accountId, scriptName, versionId } = input;
  if (scriptName !== script || !versionId) {
    return yield* new PolicyRolloutError({ message: "Missing staging policy version" });
  }
  const origin = input.urls.find(
    (url) => url.startsWith(`https://${scriptName}.`) && url.endsWith(".workers.dev"),
  );
  if (!origin) return yield* new PolicyRolloutError({ message: "Missing dev Worker URL" });
  const { items } = yield* Workers.listScriptVersions({ accountId, scriptName, perPage: 1 });
  if (items?.[0]?.id !== versionId) {
    return yield* new PolicyRolloutError({
      message: "A newer policy upload superseded this version",
    });
  }
  const { deployments } = yield* Workers.listScriptDeployments({ accountId, scriptName });
  const live = deployments[0];
  if (live?.versions.some((v) => v.versionId === versionId && v.percentage === 100))
    return { versionId };
  const stable = live?.versions.find((v) => v.percentage === 100);
  if (!live || !stable)
    return yield* new PolicyRolloutError({ message: "Dev already has split traffic" });
  let deploymentId = live.id;
  if (!live.versions.some((v) => v.versionId === versionId && v.percentage === 0)) {
    const uploaded = items[0].metadata?.createdOn;
    if (
      (live.versions.length !== 1 &&
        live.annotations?.workersMessage !== "Verify dev policy with version overrides") ||
      !uploaded ||
      !(Date.parse(live.createdOn) < Date.parse(uploaded))
    ) {
      return yield* new PolicyRolloutError({
        message: "Cannot supersede a newer or in-progress deployment",
      });
    }
    const staged = yield* Workers.createScriptDeployment({
      accountId,
      scriptName,
      strategy: "percentage",
      versions: [stable, { versionId, percentage: 0 }],
      annotations: { workersMessage: "Verify dev policy with version overrides" },
    });
    deploymentId = staged.id;
  }
  yield* checkPolicy(origin, versionId).pipe(
    Effect.retry({
      while: (e) => e._tag === "VersionPending",
      schedule: Schedule.spaced("2 seconds"),
      times: 12,
    }),
    Effect.timeout("35 seconds"),
  );
  const current = yield* Workers.listScriptDeployments({ accountId, scriptName });
  const latest = yield* Workers.listScriptVersions({ accountId, scriptName, perPage: 1 });
  if (current.deployments[0]?.id !== deploymentId || latest.items?.[0]?.id !== versionId)
    return yield* new PolicyRolloutError({ message: "Dev changed during policy verification" });
  yield* Workers.createScriptDeployment({
    accountId,
    scriptName,
    strategy: "percentage",
    versions: [{ versionId, percentage: 100 }],
    annotations: {
      workersMessage: "Staging policy passed health and organization routing checks",
    },
  });
  return { versionId };
});

export const PromoteDevPolicy = Alchemy.Action("PromoteDevPolicy", promoteDevPolicy);
