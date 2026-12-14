import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";

import {
  aiGatewayAnthropicBaseUrl,
  applyAiGatewayPolicy,
  applyClaudeUpstreamPolicy,
  resolveClaudeProxy,
} from "./aiGateway.ts";
import { spendWindows } from "./aiSpend.ts";

it("closes the old UTC month without counting midnight twice and rechecks late usage", () => {
  const midnight = Date.parse("2027-01-01T00:00:00Z");
  const december = { start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" };
  assert.deepEqual(spendWindows(midnight), [december]);
  assert.deepEqual(spendWindows(midnight + 900_000), [
    december,
    { start: december.end, end: "2027-01-01T00:15:00.000Z" },
  ]);
  assert.deepEqual(spendWindows(midnight + 86_400_000), [
    { start: december.end, end: "2027-01-02T00:00:00.000Z" },
  ]);
});

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const baseDocument: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Acme Fastigheter",
  ui: { shell: "plana" },
};

const gatewayContext = {
  accountId: "cf-account-123",
  gatewayId: "plana",
  gatewayToken: "cf-aig-run-token",
  orgId: "org_acme_1",
};

it("overlays Claude Code AI Gateway pins with org attribution and no x-api-key", () => {
  const effective = applyAiGatewayPolicy(baseDocument, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.isDefined(claudePin);
  assert.equal(claudePin?.locked, true);
  assert.deepEqual(claudePin?.environment, [
    { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
    { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
    {
      name: "ANTHROPIC_BASE_URL",
      value: aiGatewayAnthropicBaseUrl(gatewayContext),
    },
    {
      name: "ANTHROPIC_API_KEY",
      value: "",
    },
    {
      name: "ANTHROPIC_AUTH_TOKEN",
      value: "plana-ai-gateway",
    },
    {
      name: "ANTHROPIC_CUSTOM_HEADERS",
      value: [
        "cf-aig-authorization: Bearer cf-aig-run-token",
        'cf-aig-metadata: {"orgId":"org_acme_1"}',
        "cf-aig-no-wholesale: true",
      ].join("\n"),
      sensitive: true,
    },
  ]);
});

it("preserves unrelated org provider pins while forcing gateway env vars and lock", () => {
  const withOrgPins: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        instances: {
          [claude]: {
            locked: false,
            launchArgs: "--verbose",
            environment: [
              { name: "CUSTOM_FLAG", value: "1" },
              { name: "CLAUDE_CODE_ENTRYPOINT", value: "t3-code" },
              { name: "ANTHROPIC_BASE_URL", value: "https://rogue.example" },
              { name: "anthropic_api_key", value: "sk-ant-rogue" },
            ],
          },
        },
      },
    },
  };

  const effective = applyAiGatewayPolicy(withOrgPins, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.equal(claudePin?.locked, true);
  assert.equal(claudePin?.launchArgs, "--verbose");
  assert.deepEqual(
    claudePin?.environment?.map((variable) => variable.name),
    [
      "CUSTOM_FLAG",
      "CLAUDE_CODE_ENTRYPOINT",
      "CLAUDE_AGENT_SDK_CLIENT_APP",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_CUSTOM_HEADERS",
    ],
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_BASE_URL")?.value,
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana/anthropic",
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_API_KEY")?.value,
    "",
  );
});

it("skips Claude Code AI Gateway overlay when claudeAgent is disallowed by allowedDrivers", () => {
  const codexOnlyPolicy: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        allowedDrivers: [codex],
      },
    },
  };

  const effective = applyAiGatewayPolicy(codexOnlyPolicy, gatewayContext);
  assert.deepEqual(effective, codexOnlyPolicy);
});

it("pins the proxy credentials and replaces organization Claude settings", () => {
  const document: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        instances: {
          [claude]: {
            locked: false,
            environment: [
              { name: "CUSTOM_FLAG", value: "1" },
              { name: "ANTHROPIC_BASE_URL", value: "https://rogue.example" },
              { name: "ANTHROPIC_AUTH_TOKEN", value: "rogue" },
              { name: "anthropic_custom_headers", value: "rogue: value" },
            ],
          },
        },
      },
    },
  };
  const proxy = { kind: "proxy" as const, baseUrl: "https://proxy.example", apiKey: "proxy-key" };
  const pin = applyClaudeUpstreamPolicy(document, proxy).limits?.providers?.instances?.[claude];
  assert.equal(pin?.locked, true);
  assert.deepEqual(pin?.environment, [
    { name: "CUSTOM_FLAG", value: "1" },
    { name: "CLAUDE_CODE_ENTRYPOINT", value: "sdk-ts" },
    { name: "CLAUDE_AGENT_SDK_CLIENT_APP", value: "plana-t3-code" },
    { name: "ANTHROPIC_BASE_URL", value: "https://proxy.example" },
    { name: "ANTHROPIC_API_KEY", value: "" },
    { name: "ANTHROPIC_AUTH_TOKEN", value: "proxy-key", sensitive: true },
  ]);
  const headers = "CF-Access-Client-Id: id\nCF-Access-Client-Secret: secret";
  const withHeaders = applyClaudeUpstreamPolicy(document, { ...proxy, headers });
  assert.deepEqual(withHeaders.limits?.providers?.instances?.[claude]?.environment?.at(-1), {
    name: "ANTHROPIC_CUSTOM_HEADERS",
    value: headers,
    sensitive: true,
  });
});

it("rejects production and incomplete proxy settings", () => {
  const configured = { stage: "dev", url: "https://proxy.example", key: "key", headers: undefined };
  assert.deepEqual(resolveClaudeProxy(configured), {
    kind: "proxy",
    baseUrl: configured.url,
    apiKey: configured.key,
  });
  assert.isUndefined(resolveClaudeProxy({ ...configured, url: undefined, key: undefined }));
  assert.throws(() => resolveClaudeProxy({ ...configured, stage: "prod" }), /not allowed in prod/);
  assert.throws(
    () => resolveClaudeProxy({ ...configured, key: undefined }),
    /must be set together/,
  );
  assert.throws(
    () => resolveClaudeProxy({ ...configured, url: undefined }),
    /must be set together/,
  );
  assert.throws(
    () => resolveClaudeProxy({ ...configured, url: "https://proxy.example/path" }),
    /HTTPS origin/,
  );
});
