import * as Braintrust from "@distilled.cloud/braintrust/Credentials";
import * as Functions from "@distilled.cloud/braintrust/functions";
import * as PromptApi from "@distilled.cloud/braintrust/prompts";
import * as Clock from "effect/Clock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { tokenizeCliArgs } from "@t3tools/shared/cliArgs";
import { hashTelemetryId, planaOrganizationId } from "@t3tools/shared/telemetryId";
import * as Schema from "effect/Schema";

export const PromptPins = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID()),
    version: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,24}$/))),
    latest: Schema.optionalKey(Schema.Literal(true)),
    environment: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
    ),
  }).check(
    Schema.makeFilter(
      ({ version, environment, latest }) =>
        [version, environment, latest].filter((x) => x !== undefined).length === 1 ||
        "Specify exactly one prompt version, environment or latest",
    ),
  ),
).check(Schema.isMaxLength(16));

const pin = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  version: Schema.String.check(Schema.isPattern(/^[0-9]{1,24}$/)),
});
const resolved = Schema.Array(
  Schema.Struct({
    ...pin.fields,
    parameters: Schema.optionalKey(pin),
    latest: Schema.optionalKey(Schema.Literal(true)),
    environment: Schema.optionalKey(Schema.NonEmptyString),
    text: Schema.NonEmptyString,
  }),
).check(Schema.isMaxLength(16));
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
  const live = [...prompts.claudeAgent, ...prompts.codex].some(
    (pin) => pin.latest || pin.environment || pin.text.includes(instructionsSlot),
  );
  return {
    stage,
    projectId: id.value,
    token,
    prompts,
    ...(live ? { reader: yield* Config.Redacted("PLANA_BRAINTRUST_PROMPT_READER") } : {}),
  };
});
export type Project = NonNullable<Effect.Success<ReturnType<typeof projectForStage>>>;

export type PromptVersions = { readonly claudeAgent: string; readonly codex: string };

const quote = (arg: string) => "'" + arg.replaceAll("'", "'\\''") + "'";

export function applyBraintrustPolicy(
  document: ManagedPolicyDocument,
  project: Project,
  orgId: string,
  traceHistory = true,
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
  const versions = (pins: Prompts["codex"]) =>
    pins.flatMap(({ id, version, parameters }) => [
      [id, version],
      ...(parameters ? [[parameters.id, parameters.version]] : []),
    ]);
  const digest = hashTelemetryId(
    JSON.stringify([organizationId, versions(prompts.claudeAgent), versions(prompts.codex)]),
  );
  // Older workspaces drop active spans on any revision change, even when only the format changed.
  const revision =
    traceHistory && project.reader ? organizationId.slice(0, 32) + digest.slice(32) : digest;
  const labels = (pins: Prompts["codex"]) =>
    pins
      .map(
        ({ id, version, parameters }) =>
          id + "@" + version + (parameters ? "+" + parameters.id + "@" + parameters.version : ""),
      )
      .join(",");
  return {
    organizationId,
    digest,
    versions: { claudeAgent: labels(prompts.claudeAgent), codex: labels(prompts.codex) },
    document: {
      ...document,
      ...(limits?.telemetry === false ? {} : { agentTraceRevision: revision }),
      ...(pinned ? { limits: { ...limits, providers: { ...providers, instances } } } : {}),
    },
  };
}

export const resolvePins = Effect.fn("Braintrust.resolvePins")(function* (
  project: string,
  pins: typeof PromptPins.Type = [],
) {
  const read = yield* PromptApi.getPromptByPromptId;
  return yield* Effect.forEach(pins, (pin) =>
    Effect.gen(function* () {
      const { id, latest, ...selector } = pin;
      const result = yield* read({ prompt_id: id, ...selector });
      const block = result.prompt_data?.prompt;
      const message =
        block?.type === "chat" && block.messages.length === 1 ? block.messages[0] : undefined;
      const text =
        block?.type === "completion"
          ? block.content
          : message?.role === "system" || message?.role === "developer"
            ? message.content
            : undefined;
      if (
        result.project_id !== project ||
        result.id !== pin.id ||
        ("version" in pin && result._xact_id !== pin.version) ||
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 16384 ||
        !/^[0-9]{1,24}$/.test(result._xact_id) ||
        text.includes("\0") ||
        text.replace(instructionsSlot, "").includes("{{") ||
        !text.replace(instructionsSlot, "").trim()
      ) {
        return yield* Effect.die(
          "Expected an exact, project-local version with static system text",
        );
      }
      return {
        id,
        ...(latest ? { latest } : {}),
        ...(pin.environment ? { environment: pin.environment } : {}),
        version: result._xact_id,
        text,
      };
    }),
  );
});

// Cloudflare isolates can reuse completed values, but cannot share in-flight I/O between requests.
type Resolved = Prompts["claudeAgent"][number];
const instructionsSlot = "{{organization_instructions}}";
type Instructions = { id: string; version: string; text: string };
// Order successful reads by request start, even within the same clock tick.
let refreshSequence = 0;
const instructionsCache = new Map<
  string,
  { value: Instructions | undefined; until: number; sequence: number; readers: number }
>();

const organizationInstructions = Effect.fn("Braintrust.organizationInstructions")(function* (
  projectId: string,
  orgId: string,
  now: number,
  apiKey: NonNullable<Project["reader"]>,
) {
  const slug = "org-" + planaOrganizationId(orgId).slice(0, 32);
  const key = projectId + "/" + slug;
  const cached = instructionsCache.get(key) ?? {
    value: undefined,
    until: 0,
    sequence: 0,
    readers: 0,
  };
  if (cached.until > now) return cached.value;
  instructionsCache.set(key, cached);
  cached.readers++;
  const sequence = ++refreshSequence;
  const load = Effect.gen(function* () {
    const read = yield* Functions.getFunction;
    const { objects } = yield* read({ project_id: projectId, slug });
    if (!objects.length) return undefined;
    const row = objects[0];
    if (
      objects.length !== 1 ||
      !row ||
      row.project_id !== projectId ||
      row.slug !== slug ||
      row.function_type !== "parameters" ||
      row.function_data.type !== "parameters" ||
      !Schema.is(pin)({ id: row.id, version: row._xact_id })
    )
      return yield* Effect.fail("Invalid organization parameters");
    const text = row.function_data.data.organization_instructions ?? "";
    if (
      typeof text !== "string" ||
      text.length > 8192 ||
      text.includes("\0") ||
      text.includes("{{")
    )
      return yield* Effect.fail("Invalid organization instructions");
    return { id: row.id, version: row._xact_id, text };
  });
  return yield* load.pipe(
    Effect.provide([Braintrust.fromApiKey({ apiKey, apiBaseUrl }), FetchHttpClient.layer]),
    Effect.timeout("2 seconds"),
    Effect.catchCause(() =>
      Effect.logWarning("Braintrust organization parameters unavailable").pipe(Effect.as(null)),
    ),
    Effect.map((result) => {
      if (result !== null && sequence > cached.sequence) {
        cached.value = result;
        cached.sequence = sequence;
      }
      cached.until = Math.max(cached.until, now + 15000);
      return cached.value;
    }),
    Effect.ensuring(
      Effect.sync(() => {
        cached.readers--;
        // Keep successful clears visible to every overlapping read, even during eviction.
        if (instructionsCache.size > 256) {
          for (const [id, entry] of instructionsCache) {
            if (entry.readers) continue;
            instructionsCache.delete(id);
            break;
          }
        }
      }),
    ),
  );
});

const cache = new Map<string, { pin: Resolved; until: number; sequence: number }>();
export const refreshProject = Effect.fn("Braintrust.refreshProject")(function* (
  project: Project,
  orgId: string,
) {
  const apiKey = project.reader;
  if (!apiKey) return project;
  const now = yield* Clock.currentTimeMillis;
  const refresh = (pins: readonly Resolved[]) =>
    Effect.forEach(
      pins,
      (pin) =>
        Effect.gen(function* () {
          if (!pin.latest && !pin.environment) return pin;
          const key = [project.projectId, pin.id, pin.environment].join("/");
          const cached = cache.get(key);
          if (cached && cached.until > now) return cached.pin;
          const sequence = ++refreshSequence;
          const [fresh] = yield* resolvePins(project.projectId, [
            pin.environment
              ? { id: pin.id, environment: pin.environment }
              : { id: pin.id, latest: true },
          ]).pipe(
            Effect.provide([Braintrust.fromApiKey({ apiKey, apiBaseUrl }), FetchHttpClient.layer]),
            Effect.timeout("2 seconds"),
            Effect.catchCause(() =>
              Effect.logWarning("Braintrust prompt refresh failed", { id: pin.id }).pipe(
                Effect.as([]),
              ),
            ),
          );
          const latest = cache.get(key);
          if (
            latest &&
            ((pin.environment && latest.sequence > sequence) || (!fresh && latest !== cached))
          )
            return latest.pin;
          const previous = latest?.pin ?? pin;
          const current =
            fresh && (pin.environment || BigInt(fresh.version) >= BigInt(previous.version))
              ? fresh
              : previous;
          cache.set(key, {
            pin: current,
            until: now + 15000,
            sequence: fresh ? sequence : (latest?.sequence ?? 0),
          });
          return current;
        }),
      { concurrency: 4 },
    );
  const prompts = yield* Effect.all({
    claudeAgent: refresh(project.prompts.claudeAgent),
    codex: refresh(project.prompts.codex),
  });
  if (
    ![...prompts.claudeAgent, ...prompts.codex].some((pin) => pin.text.includes(instructionsSlot))
  )
    return { ...project, prompts };
  const instructions = yield* organizationInstructions(project.projectId, orgId, now, apiKey);
  const render = (pins: readonly Resolved[]) =>
    pins.map((pin) =>
      pin.text.includes(instructionsSlot)
        ? {
            ...pin,
            text: pin.text.replace(instructionsSlot, () => instructions?.text ?? "").trim(),
            ...(instructions
              ? { parameters: { id: instructions.id, version: instructions.version } }
              : {}),
          }
        : pin,
    );
  return {
    ...project,
    prompts: { claudeAgent: render(prompts.claudeAgent), codex: render(prompts.codex) },
  };
});
