import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings, ManagedPolicyDocument, ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";

import * as ServerConfig from "../config.ts";
import * as CodexAdapterV2 from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import { materializeCodexShadowHome } from "../provider/Drivers/CodexHomeLayout.ts";
import { resolveBraintrustConfig } from "./BraintrustConfig.ts";
import * as BraintrustTracing from "./BraintrustTracing.ts";

const encoder = new TextEncoder();
const decodePolicyDocument = Schema.decodeUnknownSync(ManagedPolicyDocument);
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});

function makeRecordedSpawner(
  respond: (args: ReadonlyArray<string>) => {
    readonly exitCode: number;
    readonly stderr?: string;
  },
) {
  const calls: Array<{
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Record<string, string | undefined>;
  }> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const standard = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly options?: { readonly env?: Record<string, string | undefined> };
        };
        calls.push({
          command: standard.command,
          args: standard.args,
          env: standard.options?.env ?? {},
        });
        const result = respond(standard.args);
        const stderr =
          result.stderr === undefined ? Stream.empty : Stream.make(encoder.encode(result.stderr));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: undefined as never,
          stdout: Stream.empty,
          stderr,
          all: Stream.empty,
          getInputFd: () => undefined as never,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );
  return { calls, layer };
}

const makeTracing = (input: {
  readonly tempHome: string;
  readonly env: Record<string, string>;
  readonly spawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
}) =>
  BraintrustTracing.makeBraintrustTracing(resolveBraintrustConfig({ env: input.env })).pipe(
    Effect.provide(
      Layer.mergeAll(
        input.spawner,
        Layer.succeed(HostProcess.HomeDirectory, input.tempHome),
        Layer.succeed(HostProcess.Environment, input.env),
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

it.effect(
  "BraintrustTracing delegates enable/disable to bt and reads bt's settings for status",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-trace-" });
        const codexDir = path.join(tempHome, ".codex");
        const env = {
          BRAINTRUST_API_KEY: "sk-bt-live",
          BRAINTRUST_PROJECT: "plana-development",
        };
        const spawner = makeRecordedSpawner(() => ({ exitCode: 0 }));
        const tracing = yield* makeTracing({ tempHome, env, spawner: spawner.layer });

        assert.deepEqual(yield* tracing.enable(), ["claude", "codex"]);
        const traceCalls = spawner.calls.filter((call) => call.args[0] === "trace");
        assert.deepEqual(
          traceCalls.map((call) => call.args),
          [
            BraintrustTracing.btTraceEnableArgs("claude", "plana-development"),
            BraintrustTracing.btTraceEnableArgs("codex", "plana-development"),
          ],
        );
        assert.equal(traceCalls[0]?.command, "bt");
        assert.equal(traceCalls[0]?.env.BRAINTRUST_API_KEY, "sk-bt-live");
        assert.equal(traceCalls[0]?.env.BRAINTRUST_API_URL, "https://api-eu.braintrust.dev");
        // `codex plugin marketplace` fails when CODEX_HOME does not exist.
        assert.isTrue(yield* fs.exists(codexDir));

        // The shape `bt trace enable` writes.
        yield* fs.writeFileString(
          path.join(codexDir, "braintrust.json"),
          JSON.stringify({
            trace_to_braintrust: true,
            route: { destination: { type: "project_logs", project_name: "plana-development" } },
          }),
        );
        const status = yield* tracing.status();
        assert.isTrue(status.btCliAvailable);
        assert.deepEqual(
          status.agents.map(({ agent, enabled, project }) => ({ agent, enabled, project })),
          [
            { agent: "claude", enabled: undefined, project: undefined },
            { agent: "codex", enabled: true, project: "plana-development" },
          ],
        );

        assert.deepEqual(yield* tracing.disable({ agents: ["codex"] }), ["codex"]);
        assert.deepEqual(spawner.calls.at(-1)?.args, BraintrustTracing.btTraceDisableArgs("codex"));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("BraintrustTracing surfaces bt failures and a missing project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-trace-" });
      const spawner = makeRecordedSpawner(() => ({ exitCode: 1, stderr: "not logged in" }));

      const withProject = yield* makeTracing({
        tempHome,
        env: { BRAINTRUST_PROJECT: "plana-development" },
        spawner: spawner.layer,
      });
      const failure = yield* withProject.enable({ agents: ["claude"] }).pipe(Effect.flip);
      if (failure._tag !== "BraintrustBtCliError") {
        assert.fail(`Expected BraintrustBtCliError, got ${failure._tag}`);
      }
      assert.equal(failure.exitCode, 1);
      assert.include(failure.message, "exited with code 1");
      assert.notInclude(failure.message, "not logged in");
      assert.isUndefined(failure.cause);
      assert.isFalse((yield* withProject.status()).btCliAvailable);

      const withoutProject = yield* makeTracing({ tempHome, env: {}, spawner: spawner.layer });
      const missing = yield* withoutProject.enable().pipe(Effect.flip);
      assert.equal(missing._tag, "BraintrustTracingProjectRequiredError");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("BraintrustTracing bounds bt --version in status() with a timeout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-timeout-" });
      const spawned = yield* Deferred.make<void>();
      const neverExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const hangingSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Deferred.succeed(spawned, undefined).pipe(
            Effect.as(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Deferred.await(neverExit),
                isRunning: Effect.succeed(true),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: undefined as never,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => undefined as never,
                getOutputFd: () => Stream.empty,
              }),
            ),
          ),
        ),
      );
      const tracing = yield* makeTracing({
        tempHome,
        env: { BRAINTRUST_PROJECT: "plana-development" },
        spawner: hangingSpawner,
      });

      const fiber = yield* Effect.forkChild(tracing.status());
      yield* Deferred.await(spawned);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.seconds(5));
      const status = yield* Fiber.join(fiber);
      assert.isFalse(status.btCliAvailable);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect("BraintrustTracing.layer reacts to ManagedPolicy live reload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      let activePolicy = decodePolicyDocument({
        schemaVersion: 1,
        organization: "Plana",
        braintrust: {
          project: "policy-project",
          tracing: { enabled: true, agents: ["claude"] },
        },
      });
      const policySource = Layer.succeed(ManagedPolicy.PolicySource, {
        read: Effect.sync(() => ({ path: "/test/policy.json", document: activePolicy })),
      });
      const spawner = makeRecordedSpawner(() => ({ exitCode: 0 }));

      const layer = Layer.provideMerge(
        BraintrustTracing.layer,
        ManagedPolicy.layerFromSource.pipe(
          Layer.provide(policySource),
          Layer.provide(NodeServices.layer),
        ),
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            spawner.layer,
            NodeServices.layer,
            Layer.succeed(HostProcess.Environment, { BRAINTRUST_API_KEY: "sk-bt-live" }),
            Layer.succeed(HostProcess.Platform, "linux"),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const policy = yield* ManagedPolicy.ManagedPolicy;
        const tracing = yield* BraintrustTracing.BraintrustTracing;

        const baseEnv = { PATH: "/usr/bin", BRAINTRUST_API_KEY: "sk-stale" };
        assert.deepEqual(
          tracing.applyProviderEnvironment(ProviderDriverKind.make("codex"), baseEnv),
          { PATH: "/usr/bin" },
        );
        assert.deepEqual(
          tracing.applyProviderEnvironment(ProviderDriverKind.make("claudeAgent"), baseEnv),
          {
            PATH: "/usr/bin",
            BRAINTRUST_API_URL: "https://api-eu.braintrust.dev",
            BRAINTRUST_API_KEY: "sk-bt-live",
          },
        );

        activePolicy = decodePolicyDocument({
          schemaVersion: 1,
          organization: "Plana",
          braintrust: {
            project: "policy-project-2",
            tracing: { enabled: true, agents: ["codex"] },
          },
        });
        yield* policy.reload;

        assert.deepEqual(
          tracing.applyProviderEnvironment(ProviderDriverKind.make("codex"), baseEnv),
          {
            PATH: "/usr/bin",
            BRAINTRUST_API_URL: "https://api-eu.braintrust.dev",
            BRAINTRUST_API_KEY: "sk-bt-live",
          },
        );
        assert.deepEqual(
          tracing.applyProviderEnvironment(ProviderDriverKind.make("claudeAgent"), baseEnv),
          { PATH: "/usr/bin" },
        );
        assert.equal((yield* tracing.status()).project, "policy-project-2");
      }).pipe(Effect.provide(layer));
    }),
  ),
);

it.effect("createCodexAdapterV2 applies and strips Braintrust tracing environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const capturedEnvironments: Array<NodeJS.ProcessEnv | undefined> = [];
      const mockClientFactory = Layer.succeed(CodexAdapterV2.CodexAppServerClientFactory, {
        open: (input) => {
          capturedEnvironments.push(input.environment);
          return Effect.fail(
            new ProviderAdapter.ProviderAdapterOpenSessionError({
              driver: CodexAdapterV2.CODEX_DRIVER_KIND,
              providerSessionId: input.providerSessionId,
              cause: new Error("captured"),
            }),
          );
        },
      });
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-bt-env-" });

      const runWithEnv = (hostEnv: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          const adapter = yield* CodexAdapterV2.createCodexAdapterV2({
            instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: DEFAULT_CODEX_SETTINGS,
          });
          yield* adapter
            .openSession({
              threadId: "thread-codex-bt" as never,
              providerSessionId: "session-codex-bt" as never,
              modelSelection: {
                instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                model: "gpt-5.4",
              },
              runtimePolicy: {
                runtimeMode: "full-access",
                interactionMode: "default",
                cwd: baseDir,
              },
            })
            .pipe(Effect.ignore);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              BraintrustTracing.layer.pipe(
                Layer.provide(ManagedPolicy.layerTest(undefined)),
                Layer.provide(makeRecordedSpawner(() => ({ exitCode: 0 })).layer),
              ),
              mockClientFactory,
              ServerConfig.layerTest(baseDir, { prefix: "t3-codex-bt-" }),
              IdAllocator.layer,
              McpProviderSessions.layer,
              PortScanner.layerTest,
              NodeCrypto.layer,
            ).pipe(
              Layer.provideMerge(NodeServices.layer),
              Layer.provideMerge(Layer.succeed(HostProcess.Environment, hostEnv)),
            ),
          ),
        );

      yield* runWithEnv({
        PATH: "/usr/bin",
        BRAINTRUST_API_KEY: "sk-bt-codex",
        BRAINTRUST_PROJECT: "plana-dev",
      });
      assert.equal(capturedEnvironments[0]?.BRAINTRUST_API_KEY, "sk-bt-codex");
      assert.equal(capturedEnvironments[0]?.BRAINTRUST_API_URL, "https://api-eu.braintrust.dev");

      yield* runWithEnv({
        PATH: "/usr/bin",
        BRAINTRUST_API_KEY: "sk-bt-codex",
        BRAINTRUST_API_URL: "https://old.example.com",
        BRAINTRUST_PROJECT: "plana-dev",
        T3CODE_BRAINTRUST_TRACING: "false",
      });
      assert.isUndefined(capturedEnvironments[1]?.BRAINTRUST_API_KEY);
      assert.isUndefined(capturedEnvironments[1]?.BRAINTRUST_API_URL);
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect.skipIf(!symlinksSupported)(
  "Codex authOverlay shadow homes see braintrust.json from the shared home",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-shadow-" });
        const codexDir = path.join(tempHome, ".codex");
        const shadowDir = path.join(tempHome, "codex-shadow");
        yield* fs.makeDirectory(codexDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(codexDir, "braintrust.json"),
          JSON.stringify({ trace_to_braintrust: true }),
        );

        yield* materializeCodexShadowHome({
          mode: "authOverlay",
          sharedHomePath: codexDir,
          effectiveHomePath: shadowDir,
          continuationKey: `codex:home:${codexDir}`,
        });

        const shadowJson = JSON.parse(
          yield* fs.readFileString(path.join(shadowDir, "braintrust.json")),
        ) as Record<string, unknown>;
        assert.equal(shadowJson.trace_to_braintrust, true);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it("resolveBraintrustConfig parses T3CODE_BRAINTRUST_TRACING trimmed and case-insensitively", () => {
  const base = {
    BRAINTRUST_API_KEY: "sk-bt-live",
    BRAINTRUST_PROJECT: "plana-development",
  };
  for (const raw of ["false", "FALSE", " OFF ", "NO", " false ", "0", "N"]) {
    assert.isFalse(
      resolveBraintrustConfig({ env: { ...base, T3CODE_BRAINTRUST_TRACING: raw } }).tracing.enabled,
      `expected ${JSON.stringify(raw)} to disable tracing`,
    );
  }
  for (const raw of ["true", "TRUE", " on ", "YES", "1", "Y"]) {
    assert.isTrue(
      resolveBraintrustConfig({ env: { T3CODE_BRAINTRUST_TRACING: raw } }).tracing.enabled,
      `expected ${JSON.stringify(raw)} to enable tracing`,
    );
  }
  assert.isTrue(
    resolveBraintrustConfig({ env: { ...base, T3CODE_BRAINTRUST_TRACING: "maybe" } }).tracing
      .enabled,
  );
});
