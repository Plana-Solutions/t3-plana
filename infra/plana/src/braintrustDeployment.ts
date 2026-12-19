import * as Braintrust from "@alchemy.run/braintrust";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { resolvePins, PromptPins, resolvedPrompts, projectId, apiBaseUrl } from "./braintrust.ts";
import { isEphemeralPreviewStage } from "./stagePolicy.ts";

const references = Schema.fromJsonString(
  Schema.Struct({
    claudeAgent: Schema.optionalKey(PromptPins),
    codex: Schema.optionalKey(PromptPins),
  }),
);
const encodePrompts = Schema.encodeSync(resolvedPrompts);
export const BraintrustPromptSecrets = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    // Skip remote prompt resolution on ephemeral previews (Braintrust is disabled there) and during
    // emergency rollback, drift, lease acquisition, or teardown so Braintrust outages never block recovery.
    const stage = yield* Effect.serviceOption(Alchemy.Stage);
    if (Option.isSome(stage) && isEphemeralPreviewStage(stage.value)) {
      return ConfigProvider.fromUnknown({});
    }
    const skip = yield* Config.option(Config.String("PLANA_SKIP_PROMPT_FETCH"));
    if (Option.isSome(skip) && skip.value === "1") {
      return ConfigProvider.fromUnknown({});
    }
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
