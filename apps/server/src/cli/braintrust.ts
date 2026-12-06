import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import * as BraintrustConfig from "../braintrust/BraintrustConfig.ts";
import * as BraintrustPrompts from "../braintrust/BraintrustPrompts.ts";
import * as BraintrustTracing from "../braintrust/BraintrustTracing.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const encodeFormattedJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const quietManagedPolicyLayer = ManagedPolicy.layer.pipe(
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
);

const promptsLayer = BraintrustPrompts.layer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(quietManagedPolicyLayer),
);

const tracingLayer = BraintrustTracing.layer.pipe(Layer.provide(quietManagedPolicyLayer));

const agentsFlag = Flag.String("agents").pipe(
  Flag.withSchema(BraintrustConfig.BraintrustTracingAgentsFromCsv),
  Flag.optional,
);

const statusCommand = Command.make("status", {
  json: Flag.Boolean("json").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Emit machine-readable JSON."),
  ),
  checkPrompts: Flag.Boolean("check-prompts").pipe(
    Flag.withDefault(false),
    Flag.withDescription("Fetch configured system prompt slugs from Braintrust now."),
  ),
}).pipe(
  Command.withDescription(
    "Show Braintrust system prompt configuration and `bt trace` status for Claude and Codex.",
  ),
  Command.withHandler(
    Effect.fn("cli.braintrust.status")(function* ({ json, checkPrompts }) {
      const result = yield* Effect.gen(function* () {
        const prompts = yield* BraintrustPrompts.BraintrustPrompts;
        const tracing = yield* BraintrustTracing.BraintrustTracing;
        const [promptStatus, tracingStatus] = yield* Effect.all([
          prompts.status(),
          tracing.status(),
        ]);
        const checkedPrompts = checkPrompts
          ? yield* Effect.forEach(
              Array.from(
                new Set(
                  [
                    promptStatus.slugs.defaultSlug,
                    promptStatus.slugs.portfolioSlug,
                    promptStatus.slugs.propertySlug,
                  ].filter((slug): slug is string => slug !== undefined),
                ),
              ),
              (slug) => prompts.fetchPrompt(slug),
              { concurrency: "unbounded" },
            )
          : undefined;
        return {
          prompts:
            checkedPrompts === undefined
              ? promptStatus
              : {
                  ...promptStatus,
                  checked: checkedPrompts.map((prompt) => ({
                    slug: prompt.slug,
                    status: "loaded" as const,
                    id: prompt.id,
                    version: prompt.version,
                  })),
                },
          tracing: tracingStatus,
        };
      }).pipe(Effect.provide(Layer.mergeAll(promptsLayer, tracingLayer)));

      if (json) {
        yield* Console.log(encodeFormattedJson(result));
        return;
      }

      const checkedLines =
        "checked" in result.prompts
          ? result.prompts.checked.map(
              (entry) => `  Checked ${entry.slug}: ${entry.status} (version ${entry.version})`,
            )
          : result.prompts.cached.map(
              (entry) =>
                `  Checked ${entry.slug}: ${entry.status}${entry.version === undefined ? "" : ` (version ${entry.version})`}`,
            );

      const lines = [
        "Braintrust",
        `  API URL: ${result.prompts.apiUrl}`,
        `  API key: ${result.prompts.apiKeyConfigured ? "configured (env)" : "not set (BRAINTRUST_API_KEY)"}`,
        `  Project: ${result.prompts.project ?? "(not set)"}`,
        `  Environment: ${result.prompts.environment ?? "(latest)"}`,
        "",
        "System prompts (server-injected -> Claude, Codex, Antigravity)",
        `  Default slug: ${result.prompts.slugs.defaultSlug}${result.prompts.slugs.usingPlaceholderDefault ? " (placeholder)" : ""}`,
        `  Portfolio slug: ${result.prompts.slugs.portfolioSlug ?? "(uses default)"}`,
        `  Property slug: ${result.prompts.slugs.propertySlug ?? "(uses default)"}`,
        ...checkedLines,
        "",
        "Agent tracing (`bt trace` -> Claude, Codex)",
        `  Enabled: ${result.tracing.enabled ? "yes" : "no"}`,
        `  Trace project: ${result.tracing.project ?? "(not set)"}`,
        `  bt CLI on PATH: ${result.tracing.btCliAvailable ? "yes" : `no. ${BraintrustTracing.BT_INSTALL_HINT}`}`,
        ...result.tracing.agents.map(
          (agent) =>
            `  ${agent.agent}: ${agent.enabled === undefined ? "not set up" : agent.enabled ? "tracing" : "off"}${agent.project === undefined ? "" : ` -> ${agent.project}`} (${agent.configPath})`,
        ),
      ];
      yield* Console.log(lines.join("\n"));
    }),
  ),
);

const traceEnableCommand = Command.make("trace-enable", {
  project: Flag.String("project").pipe(
    Flag.optional,
    Flag.withDescription("Braintrust project name (overrides BRAINTRUST_PROJECT)."),
  ),
  agents: agentsFlag.pipe(Flag.withDescription("Comma-separated agents to enable: claude,codex.")),
}).pipe(
  Command.withDescription(
    "Run `bt trace enable` so Claude Code and Codex send traces to Braintrust.",
  ),
  Command.withHandler(
    Effect.fn("cli.braintrust.traceEnable")(function* ({ project, agents }) {
      const results = yield* Effect.gen(function* () {
        const tracing = yield* BraintrustTracing.BraintrustTracing;
        return yield* tracing.enable({
          ...(Option.isSome(project) ? { project: project.value } : {}),
          agents: Option.getOrUndefined(agents),
        });
      }).pipe(Effect.provide(tracingLayer));

      for (const agent of results) {
        yield* Console.log(`${agent}: tracing on (new ${agent} sessions pick it up)`);
      }
    }),
  ),
);

const traceDisableCommand = Command.make("trace-disable", {
  agents: agentsFlag.pipe(Flag.withDescription("Comma-separated agents to disable: claude,codex.")),
}).pipe(
  Command.withDescription("Run `bt trace disable` for Claude Code and Codex."),
  Command.withHandler(
    Effect.fn("cli.braintrust.traceDisable")(function* ({ agents }) {
      const results = yield* Effect.gen(function* () {
        const tracing = yield* BraintrustTracing.BraintrustTracing;
        return yield* tracing.disable({ agents: Option.getOrUndefined(agents) });
      }).pipe(Effect.provide(tracingLayer));

      for (const agent of results) {
        yield* Console.log(`${agent}: tracing off`);
      }
    }),
  ),
);

export const braintrustCommand = Command.make("braintrust").pipe(
  Command.withDescription(
    "Inspect Braintrust system prompt configuration and manage `bt trace` hooks for Claude and Codex.",
  ),
  Command.withSubcommands([statusCommand, traceEnableCommand, traceDisableCommand]),
);
