import * as Prompts from "@alchemy.run/braintrust/Prompts";
import { fromApiKey } from "@distilled.cloud/braintrust/Credentials";
import { rejectRedirects } from "@distilled.cloud/core/send";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { resolvePins, PromptPins, resolvedPrompts, projectId, apiBaseUrl } from "./braintrust.ts";

const references = Schema.fromJsonString(
  Schema.Struct({
    claudeAgent: Schema.optionalKey(PromptPins),
    codex: Schema.optionalKey(PromptPins),
  }),
);
const encodePrompts = Schema.encodeSync(resolvedPrompts);
export const BraintrustPromptSecrets = ConfigProvider.layerAdd(
  Effect.gen(function* () {
    const pins = yield* Config.option(Config.schema(references, "BRAINTRUST_PROMPTS"));
    if (Option.isNone(pins)) return ConfigProvider.fromUnknown({});
    const project = yield* projectId;
    const apiKey = yield* Config.Redacted("BRAINTRUST_API_KEY");
    const prompts = yield* Effect.gen(function* () {
      const read = Effect.fnUntraced(function* (
        request: Omit<Prompts.ResolvePromptRequest, "project_id">,
      ) {
        const resolve = yield* Prompts.Resolve<never>({
          ...request,
          project_id: project,
        });
        return yield* resolve();
      });
      return yield* Effect.all({
        claudeAgent: resolvePins(read, pins.value.claudeAgent),
        codex: resolvePins(read, pins.value.codex),
      });
    }).pipe(
      rejectRedirects,
      Effect.provide(
        Prompts.ResolveHttp.pipe(
          Layer.provide([fromApiKey({ apiKey, apiBaseUrl }), FetchHttpClient.layer]),
        ),
      ),
    );
    return ConfigProvider.fromUnknown({ PLANA_RESOLVED_PROMPTS: encodePrompts(prompts) });
  }),
);
