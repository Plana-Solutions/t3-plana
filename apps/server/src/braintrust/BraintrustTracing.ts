import type { BraintrustTracingAgent, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  type BraintrustConfigResolver,
  type ResolvedBraintrustConfig,
  applyBraintrustTracingEnvironment,
  makeBraintrustConfigResolver,
} from "./BraintrustConfig.ts";

export const BT_INSTALL_HINT =
  "Install the Braintrust CLI (`npm i -g @braintrust/bt`, or see https://docs.braintrust.dev/reference/cli/quickstart) and retry.";

const BT_VERSION_TIMEOUT = Duration.seconds(5);

export class BraintrustTracingProjectRequiredError extends Schema.TaggedError<BraintrustTracingProjectRequiredError>()(
  "BraintrustTracingProjectRequiredError",
  {},
) {
  override get message(): string {
    return "A Braintrust project name is required (set BRAINTRUST_PROJECT, ManagedPolicy.braintrust.project, or pass --project).";
  }
}

export class BraintrustBtCliError extends Schema.TaggedError<BraintrustBtCliError>()(
  "BraintrustBtCliError",
  {
    agent: Schema.String,
    operation: Schema.Literals(["enable", "disable"]),
    exitCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    if (this.exitCode === undefined) {
      return `Failed to run \`bt trace ${this.operation} ${this.agent}\`. ${BT_INSTALL_HINT}`;
    }
    return `\`bt trace ${this.operation} ${this.agent}\` exited with code ${this.exitCode}.`;
  }
}

export type BraintrustTracingError = BraintrustTracingProjectRequiredError | BraintrustBtCliError;

export interface AgentTraceStatus {
  readonly agent: BraintrustTracingAgent;
  readonly configPath: string;
  readonly enabled: boolean | undefined;
  readonly project: string | undefined;
}

export interface BraintrustTracingStatus {
  readonly enabled: boolean;
  readonly apiKeyConfigured: boolean;
  readonly apiUrl: string;
  readonly project: string | undefined;
  readonly configuredAgents: ReadonlyArray<BraintrustTracingAgent>;
  readonly btCliAvailable: boolean;
  readonly agents: ReadonlyArray<AgentTraceStatus>;
}

const AgentTraceSettings = Schema.Struct({
  trace_to_braintrust: Schema.optional(Schema.Boolean),
  route: Schema.optional(
    Schema.Struct({
      destination: Schema.optional(Schema.Struct({ project_name: Schema.optional(Schema.String) })),
    }),
  ),
});
const decodeAgentTraceSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(AgentTraceSettings),
);

export function btTraceEnableArgs(
  agent: BraintrustTracingAgent,
  project: string,
): ReadonlyArray<string> {
  return ["trace", "enable", agent, "--project", project, "--quiet", "--no-color"];
}

export function btTraceDisableArgs(agent: BraintrustTracingAgent): ReadonlyArray<string> {
  return ["trace", "disable", agent, "--quiet", "--no-color"];
}

/** Where `bt trace` keeps an agent's user-scope `braintrust.json`. */
function resolveAgentConfigHome(input: {
  readonly agent: BraintrustTracingAgent;
  readonly homeDirectory: string;
  readonly env: NodeJS.ProcessEnv;
  readonly path: Path.Path;
}): string {
  const override = (
    input.agent === "claude" ? input.env.CLAUDE_CONFIG_DIR : input.env.CODEX_HOME
  )?.trim();
  if (override !== undefined && override.length > 0) return input.path.resolve(override);
  return input.path.join(input.homeDirectory, input.agent === "claude" ? ".claude" : ".codex");
}

export class BraintrustTracing extends Context.Service<
  BraintrustTracing,
  {
    readonly config: ResolvedBraintrustConfig;
    /** Apply or strip Braintrust credentials on a spawned agent's base environment. */
    readonly applyProviderEnvironment: (
      driver: ProviderDriverKind,
      baseEnv: NodeJS.ProcessEnv,
    ) => NodeJS.ProcessEnv;
    readonly status: () => Effect.Effect<BraintrustTracingStatus>;
    readonly enable: (input?: {
      readonly agents?: ReadonlyArray<BraintrustTracingAgent> | undefined;
      readonly project?: string | undefined;
    }) => Effect.Effect<ReadonlyArray<BraintrustTracingAgent>, BraintrustTracingError>;
    readonly disable: (input?: {
      readonly agents?: ReadonlyArray<BraintrustTracingAgent> | undefined;
    }) => Effect.Effect<ReadonlyArray<BraintrustTracingAgent>, BraintrustTracingError>;
  }
>()("t3/braintrust/BraintrustTracing") {}

const makeWithResolver = Effect.fn("BraintrustTracing.make")(function* (
  resolveConfig: BraintrustConfigResolver,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const btEnvFor = (config: ResolvedBraintrustConfig): NodeJS.ProcessEnv => ({
    ...hostEnv,
    BRAINTRUST_API_URL: config.tracing.apiUrl,
    ...(config.apiKey === undefined ? {} : { BRAINTRUST_API_KEY: Redacted.value(config.apiKey) }),
  });

  const runBt = (args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const config = yield* resolveConfig.current;
        const btEnv = btEnvFor(config);
        const spec = yield* resolveSpawnCommand("bt", args, { env: btEnv }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
        );
        const handle = yield* spawner.spawn(
          ChildProcess.make(spec.command, spec.args, {
            env: btEnv,
            extendEnv: false,
            shell: spec.shell,
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), output: `${stdout}${stderr}` };
      }),
    );

  const btCliAvailable = runBt(["--version"]).pipe(
    Effect.map((result) => result.exitCode === 0),
    Effect.timeoutOption(BT_VERSION_TIMEOUT),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  );

  const configPathFor = (agent: BraintrustTracingAgent) =>
    path.join(
      resolveAgentConfigHome({ agent, homeDirectory, env: hostEnv, path }),
      "braintrust.json",
    );

  const runToggle = Effect.fn("BraintrustTracing.runToggle")(function* (
    operation: "enable" | "disable",
    agent: BraintrustTracingAgent,
    args: ReadonlyArray<string>,
  ) {
    // `codex plugin marketplace` refuses a CODEX_HOME that does not exist yet.
    yield* fileSystem
      .makeDirectory(path.dirname(configPathFor(agent)), { recursive: true })
      .pipe(Effect.ignore);
    const result = yield* runBt(args).pipe(
      Effect.mapError((cause) => new BraintrustBtCliError({ agent, operation, cause })),
    );
    if (result.exitCode !== 0) {
      return yield* new BraintrustBtCliError({
        agent,
        operation,
        exitCode: result.exitCode,
      });
    }
    return agent;
  });

  const status = Effect.fn("BraintrustTracing.status")(function* () {
    const config = yield* resolveConfig.current;
    const agents = yield* Effect.forEach(["claude", "codex"] as const, (agent) => {
      const configPath = configPathFor(agent);
      return fileSystem.readFileString(configPath).pipe(
        Effect.map(decodeAgentTraceSettings),
        Effect.orElseSucceed(() => Option.none()),
        Effect.map((settings): AgentTraceStatus => ({
          agent,
          configPath,
          enabled: Option.getOrUndefined(settings)?.trace_to_braintrust,
          project: Option.getOrUndefined(settings)?.route?.destination?.project_name,
        })),
      );
    });
    return {
      enabled: config.tracing.enabled,
      apiKeyConfigured: config.apiKey !== undefined,
      apiUrl: config.tracing.apiUrl,
      project: config.tracing.project,
      configuredAgents: config.tracing.agents,
      btCliAvailable: yield* btCliAvailable,
      agents,
    } satisfies BraintrustTracingStatus;
  });

  const enable = Effect.fn("BraintrustTracing.enable")(function* (input?: {
    readonly agents?: ReadonlyArray<BraintrustTracingAgent> | undefined;
    readonly project?: string | undefined;
  }) {
    const config = yield* resolveConfig.current;
    const project = input?.project?.trim() || config.tracing.project;
    if (project === undefined || project.length === 0) {
      return yield* new BraintrustTracingProjectRequiredError();
    }
    return yield* Effect.forEach(input?.agents ?? config.tracing.agents, (agent) =>
      runToggle("enable", agent, btTraceEnableArgs(agent, project)),
    );
  });

  const disable = Effect.fn("BraintrustTracing.disable")(function* (input?: {
    readonly agents?: ReadonlyArray<BraintrustTracingAgent> | undefined;
  }) {
    const config = yield* resolveConfig.current;
    return yield* Effect.forEach(input?.agents ?? config.tracing.agents, (agent) =>
      runToggle("disable", agent, btTraceDisableArgs(agent)),
    );
  });

  return BraintrustTracing.of({
    get config() {
      return resolveConfig.currentSync();
    },
    applyProviderEnvironment: (driver, baseEnv) =>
      applyBraintrustTracingEnvironment(baseEnv, resolveConfig.currentSync(), driver),
    status,
    enable,
    disable,
  });
});

export const makeBraintrustTracing = (config: ResolvedBraintrustConfig) =>
  makeWithResolver({
    currentSync: () => config,
    current: Effect.succeed(config),
  });

const make = Effect.gen(function* () {
  const resolver = yield* makeBraintrustConfigResolver;
  return yield* makeWithResolver(resolver);
});

export const layer = Layer.effect(BraintrustTracing, make);
