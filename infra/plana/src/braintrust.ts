import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import type { TraceDriver } from "@t3tools/contracts/sandbox";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Schema from "effect/Schema";

const pin = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  version: Schema.String.check(Schema.isPattern(/^[0-9]{1,24}$/)),
});
const resolved = Schema.Array(Schema.Struct({ ...pin.fields, text: Schema.NonEmptyString })).check(
  Schema.isMaxLength(16),
);
export const apiBaseUrl = "https://api-eu.braintrust.dev";
export const projectId = Config.schema(
  Schema.String.check(Schema.isUUID()),
  "BRAINTRUST_PROJECT_ID",
);
export const resolvedPrompts = Schema.fromJsonString(
  Schema.Struct({ claudeAgent: resolved, codex: resolved }),
);
type Prompts = typeof resolvedPrompts.Type;

export const projectForStage = Effect.fn("Braintrust.projectForStage")(function* (stage: string) {
  // Preview stacks fall back to dev secrets. They must never write to the dev project.
  if (stage !== "dev" && stage !== "staging" && stage !== "prod") return;
  const id = yield* Config.option(projectId);
  if (Option.isNone(id)) return;
  const token = yield* Config.Redacted("BRAINTRUST_TRACE_TOKEN");
  const prompts = yield* Config.schema(resolvedPrompts, "PLANA_RESOLVED_PROMPTS").pipe(
    Config.withDefault({ claudeAgent: [], codex: [] }),
  );
  return { stage, projectId: id.value, token, prompts };
});
export type Project = NonNullable<Effect.Success<ReturnType<typeof projectForStage>>>;

export const pinsFor = (prompts: Prompts, driver: TraceDriver) =>
  driver === "claudeAgent" || driver === "codex" ? prompts[driver] : [];

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function applyBraintrustPolicy(
  document: ManagedPolicyDocument,
  project: Project,
  orgId: string,
) {
  const organizationId = hashTelemetryId(JSON.stringify([project.stage, project.projectId, orgId]));
  const limits = document.limits;
  const providers = limits?.providers;
  const instances = { ...providers?.instances };
  const prompts = { ...project.prompts };
  let pinned = false;
  for (const driver of ["claudeAgent", "codex"] as const) {
    const key = ProviderDriverKind.make(driver);
    if (providers?.allowedDrivers && !providers.allowedDrivers.includes(key)) {
      prompts[driver] = [];
      continue;
    }
    const existing = instances[key];
    const pins = prompts[driver];
    if (!pins.length) continue;
    const launchArgs = existing?.launchArgs;
    const args = tokenizeCliArgs(launchArgs);
    const conflict = args.some((arg) =>
      driver === "claudeAgent"
        ? /^--append-system-prompt(-file)?(=|$)/.test(arg)
        : /^(?:-c|--config=)?developer_instructions\s*=/.test(arg),
    );
    if (conflict) {
      prompts[driver] = [];
      continue;
    }
    const text = pins.map((pin) => pin.text).join("\n\n");
    const flag =
      driver === "claudeAgent"
        ? "--append-system-prompt " + quote(text)
        : "-c " + quote("developer_instructions=" + JSON.stringify(text));
    instances[key] = {
      ...existing,
      locked: true,
      launchArgs: [launchArgs, flag].filter(Boolean).join(" "),
    };
    pinned = true;
  }
  const versions = (pins: Prompts["codex"]) => pins.map(({ id, version }) => [id, version]);
  const revision = hashTelemetryId(
    JSON.stringify([organizationId, versions(prompts.claudeAgent), versions(prompts.codex)]),
  );
  return {
    organizationId,
    prompts,
    document: {
      ...document,
      ...(limits?.telemetry === false ? {} : { agentTraceRevision: revision }),
      ...(pinned ? { limits: { ...limits, providers: { ...providers, instances } } } : {}),
    },
  };
}
