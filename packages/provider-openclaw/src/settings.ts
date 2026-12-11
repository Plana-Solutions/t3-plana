// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const OpenClawSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    gatewayUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Gateway URL",
        description:
          "Use wss:// for remote Gateways. Agents run in their OpenClaw workspace with Gateway permissions.",
        providerSettingsForm: {
          placeholder: "ws://127.0.0.1:18789",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    token: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Gateway token",
        description: "Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Gateway token",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["gatewayUrl", "token"],
  },
);
export type OpenClawSettings = typeof OpenClawSettings.Type;
