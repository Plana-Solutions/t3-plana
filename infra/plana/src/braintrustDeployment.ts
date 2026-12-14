import * as Braintrust from "@alchemy.run/braintrust";
import * as Prompts from "@distilled.cloud/braintrust/prompts";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { resolvedPrompts, projectId, apiBaseUrl } from "./braintrust.ts";

const PromptPins = Schema.Array(
  Schema.Struct({
    id: Schema.String.check(Schema.isUUID()),
    version: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9]{1,24}$/))),
    environment: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
    ),
  }).check(
    Schema.makeFilter(
      ({ version, environment }) =>
        (version === undefined) !== (environment === undefined) ||
        "Specify exactly one prompt version or environment",
    ),
  ),
).check(Schema.isMaxLength(16));

const references = Schema.fromJsonString(
  Schema.Struct({
    claudeAgent: Schema.optionalKey(PromptPins),
    codex: Schema.optionalKey(PromptPins),
  }),
);
const encodePrompts = Schema.encodeSync(resolvedPrompts);
const resolvePins = Effect.fn("Braintrust.resolvePins")(function* (
  project: string,
  pins: typeof PromptPins.Type = [],
) {
  const read = yield* Prompts.getPromptByPromptId;
  return yield* Effect.forEach(pins, (pin) =>
    Effect.gen(function* () {
      const { id, ...selector } = pin;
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
        text.includes("\0") ||
        text.includes("{{")
      ) {
        return yield* Effect.die(
          "Expected an exact, project-local version with static system text",
        );
      }
      return { id, version: result._xact_id, text };
    }),
  );
});

// Only the deploy process gets the reader. A promotion takes effect on the next policy deploy.
export const BraintrustPromptSecrets = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    const pins = yield* Config.option(Config.schema(references, "BRAINTRUST_PROMPTS"));
    if (Option.isNone(pins)) return ConfigProvider.fromUnknown({});
    const project = yield* projectId;
    const apiKey = yield* Config.Redacted("BRAINTRUST_API_KEY");
    const prompts = yield* Effect.all({
      claudeAgent: resolvePins(project, pins.value.claudeAgent),
      codex: resolvePins(project, pins.value.codex),
    }).pipe(Effect.provide([Braintrust.fromApiKey({ apiKey, apiBaseUrl }), FetchHttpClient.layer]));
    return ConfigProvider.fromUnknown({ PLANA_RESOLVED_PROMPTS: encodePrompts(prompts) });
  }),
);
