import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import {
  PLANA_SHARED_MOUNT_PATH,
  buildArchilMountArgv,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3LinkThenServeArgv,
  buildT3LinkThenServeCheckArgv,
  buildT3LinkThenServeLockArgv,
  buildT3LinkThenServeStopStaleArgv,
  buildT3ServeArgv,
  buildT3ServerArgv,
  SANDBOX_LINK_TOKEN_ENV,
  sandboxStateBaseDir,
  UNLINKED_PROCESS_RESTART_AFTER_SECONDS,
  type ArchilDiskMountConfig,
  type SandboxContainerEnvInput,
} from "../bootstrap/sandboxBlueprint.ts";
import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaV2SandboxPool from "./DaytonaV2SandboxPool.ts";

export const DaytonaV2BootstrapStep = Schema.Literals([
  "resolve_sandbox",
  "create_dirs",
  "write_environment_id",
  "mount_archil",
  "connect_link",
  "start_t3",
]);
export type DaytonaV2BootstrapStep = typeof DaytonaV2BootstrapStep.Type;

export class DaytonaV2BootstrapError extends Schema.TaggedError<DaytonaV2BootstrapError>()(
  "DaytonaV2BootstrapError",
  {
    step: DaytonaV2BootstrapStep,
    providerInstanceId: Schema.String,
    externalId: Schema.String,
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const suffix = this.detail ? `: ${this.detail}` : "";
    return `Daytona v2 sandbox '${this.externalId}' bootstrap failed at '${this.step}'${suffix}`;
  }
}

const isDaytonaV2BootstrapError = Schema.is(DaytonaV2BootstrapError);

const LINK_LOCK_BUSY_DETAIL = "another call is starting the link process";
/** A call holds the lock for a few sandbox calls and the pid wait. */
const LINK_LOCK_WAIT_SECONDS = 30;

const SERVER_PID_MISSING_DETAIL = "the started server wrote no pid file";
/** Checks 500 ms apart: about 3 s, well inside the relay's wake call limit. */
const SERVER_PID_WAIT_CHECKS = 6;

export interface DaytonaV2SandboxTarget {
  readonly providerInstanceId: string;
  readonly externalId: string;
}

export interface DaytonaV2SandboxLinkRequest extends SandboxContainerEnvInput {
  readonly target: DaytonaV2SandboxTarget;
  readonly archil?: ArchilDiskMountConfig;
  readonly archilMountTimeoutMs?: number;
  /** The relay-minted token the process authorizes with, in `SANDBOX_LINK_TOKEN_ENV`. */
  readonly linkToken: string;
  /**
   * The relay holds this sandbox's link, so the process is the server alone, with no link step.
   * Without it the process links first and then becomes the server.
   */
  readonly linked?: boolean;
}

export interface DaytonaV2SandboxLinkResult {
  readonly environmentId: EnvironmentId;
  readonly externalId: string;
  readonly archilMounted: boolean;
}

export interface DaytonaV2StartT3Request extends SandboxContainerEnvInput {
  readonly target: DaytonaV2SandboxTarget;
  readonly archil?: ArchilDiskMountConfig;
  readonly archilMountTimeoutMs?: number;
}

export interface DaytonaV2StartT3Result {
  readonly environmentId: EnvironmentId;
  readonly externalId: string;
  readonly t3ProcessId: string;
  readonly archilMounted: boolean;
}

/**
 * Daytona-native bootstrapper built on Alchemy's `DaytonaV2.CreateSandboxClient`:
 * starts one process that links with the relay-minted token and serves, or only serves when the
 * sandbox is already linked (reusing persisted `userdata/secrets`).
 */
export class DaytonaV2SandboxBootstrap extends Context.Service<
  DaytonaV2SandboxBootstrap,
  {
    readonly bootstrapAndStartLink: (
      input: DaytonaV2SandboxLinkRequest,
    ) => Effect.Effect<DaytonaV2SandboxLinkResult, DaytonaV2BootstrapError>;
    readonly startT3Server: (
      input: DaytonaV2StartT3Request,
    ) => Effect.Effect<DaytonaV2StartT3Result, DaytonaV2BootstrapError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap") {}

const makeBootstrap = Effect.gen(function* () {
  const pool = yield* DaytonaV2SandboxPool.DaytonaV2SandboxPool;

  const resolveSandboxHandle = Effect.fnUntraced(function* (target: DaytonaV2SandboxTarget) {
    const { providerInstanceId, externalId } = target;
    const { client, runtimeContext } = yield* pool.resolve(providerInstanceId).pipe(
      Effect.mapError(
        (cause) =>
          new DaytonaV2BootstrapError({
            step: "resolve_sandbox",
            providerInstanceId,
            externalId,
            cause,
          }),
      ),
    );
    const sandbox = yield* client.get(externalId).pipe(
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.mapError(
        (cause) =>
          new DaytonaV2BootstrapError({
            step: "resolve_sandbox",
            providerInstanceId,
            externalId,
            cause,
          }),
      ),
    );
    if (sandbox === undefined) {
      return yield* new DaytonaV2BootstrapError({
        step: "resolve_sandbox",
        providerInstanceId,
        externalId,
        detail: "sandbox not found",
      });
    }
    return { sandbox, runtimeContext };
  });

  const prepareDirsAndMountArchil = Effect.fnUntraced(function* (input: {
    readonly target: DaytonaV2SandboxTarget;
    readonly sandbox: DaytonaV2.ScopedDaytonaV2Sandbox;
    readonly runtimeContext: Alchemy.BaseRuntimeContext;
    readonly environmentId: EnvironmentId;
    readonly localStateRoot?: string;
    readonly sharedMountPath?: string;
    readonly archil?: ArchilDiskMountConfig;
    readonly archilMountTimeoutMs?: number;
  }) {
    const { providerInstanceId, externalId } = input.target;
    const run = <A, E>(
      step: DaytonaV2BootstrapStep,
      eff: Effect.Effect<A, E, Alchemy.RuntimeContext>,
    ) =>
      eff.pipe(
        Effect.provideService(Alchemy.RuntimeContext, input.runtimeContext),
        Effect.mapError(
          (cause) =>
            new DaytonaV2BootstrapError({
              step,
              providerInstanceId,
              externalId,
              cause,
            }),
        ),
      );

    const stateDir = `${sandboxStateBaseDir(input.environmentId, input.localStateRoot)}/userdata`;
    const mountPath = input.archil?.mountPath ?? input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH;

    yield* run(
      "create_dirs",
      Effect.all([input.sandbox.files.makeDir(stateDir), input.sandbox.files.makeDir(mountPath)]),
    );

    // `t3` adopts this id instead of generating one, so it links under the provisioned id.
    const environmentIdPath = `${stateDir}/environment-id`;
    const persistedEnvironmentId = yield* run(
      "write_environment_id",
      input.sandbox.files.readText(environmentIdPath).pipe(
        Effect.map((text) => text.trim()),
        Effect.catchTags({ FileNotFound: () => Effect.succeed("") }),
      ),
    );
    if (persistedEnvironmentId === "") {
      yield* run(
        "write_environment_id",
        input.sandbox.files.write(environmentIdPath, `${input.environmentId}\n`),
      );
    } else if (persistedEnvironmentId !== input.environmentId) {
      return yield* new DaytonaV2BootstrapError({
        step: "write_environment_id",
        providerInstanceId,
        externalId,
        detail: `${environmentIdPath} holds environment id '${persistedEnvironmentId}', expected '${input.environmentId}'`,
      });
    }

    if (input.archil === undefined) {
      return { mountPath, archilMounted: false };
    }

    const mountCheck = yield* run(
      "mount_archil",
      input.sandbox.exec(["mountpoint", "-q", mountPath]),
    );
    if (mountCheck.exitCode === 0) {
      return { mountPath, archilMounted: true };
    }

    const mountArgv = buildArchilMountArgv({ ...input.archil, mountPath });
    const mountResult = yield* run(
      "mount_archil",
      input.sandbox.exec(mountArgv, {
        env: {
          ARCHIL_MOUNT_TOKEN: Redacted.value(input.archil.mountToken),
        },
        timeout: Duration.millis(input.archilMountTimeoutMs ?? 30_000),
      }),
    );
    if (mountResult.exitCode !== 0) {
      return yield* new DaytonaV2BootstrapError({
        step: "mount_archil",
        providerInstanceId,
        externalId,
        detail: `archil mount exited with code ${mountResult.exitCode}`,
      });
    }
    return { mountPath, archilMounted: true };
  });

  return DaytonaV2SandboxBootstrap.of({
    bootstrapAndStartLink: Effect.fn("DaytonaV2SandboxBootstrap.bootstrapAndStartLink")(
      function* (input) {
        const { providerInstanceId, externalId } = input.target;
        const { sandbox, runtimeContext } = yield* resolveSandboxHandle(input.target);
        const processInput = {
          environmentId: input.environmentId,
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
        };
        const runLinkStep = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
          eff.pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) =>
                new DaytonaV2BootstrapError({
                  step: "connect_link",
                  providerInstanceId,
                  externalId,
                  cause,
                }),
            ),
          );
        const isAlive = runLinkStep(sandbox.exec(buildT3LinkThenServeCheckArgv(processInput))).pipe(
          Effect.map((checked) => checked.exitCode === 0),
        );
        // The process was started after the mount, so it is mounted when one is configured.
        const alreadyRunning = {
          environmentId: input.environmentId,
          externalId,
          archilMounted: input.archil !== undefined,
        };

        // Every connect to a running sandbox asks, so a live linked server costs one check.
        if (input.linked && (yield* isAlive)) {
          return alreadyRunning;
        }

        const { mountPath, archilMounted } = yield* prepareDirsAndMountArchil({
          target: input.target,
          sandbox,
          runtimeContext,
          environmentId: input.environmentId,
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
          ...(input.sharedMountPath === undefined
            ? {}
            : { sharedMountPath: input.sharedMountPath }),
          ...(input.archil === undefined ? {} : { archil: input.archil }),
          ...(input.archilMountTimeoutMs === undefined
            ? {}
            : { archilMountTimeoutMs: input.archilMountTimeoutMs }),
        });

        const env = {
          ...buildSandboxContainerEnv({ ...input, sharedMountPath: mountPath }),
          [SANDBOX_LINK_TOKEN_ENV]: input.linkToken,
        };
        const argv = input.linked
          ? buildT3ServeArgv(processInput)
          : buildT3LinkThenServeArgv(processInput);

        // `start` can return before the shell writes its pid. The lock is held until a check
        // finds the process, and one never confirmed is killed before the lock is released, or
        // the next call would start another.
        const start = Effect.gen(function* () {
          if (!input.linked) {
            // The relay has no link for it. Once it is past linking, stop it so it starts again,
            // links with this call's token and serves. Under the lock, so no other call races it.
            yield* runLinkStep(
              sandbox.exec(
                buildT3LinkThenServeStopStaleArgv({
                  ...processInput,
                  olderThanSeconds: UNLINKED_PROCESS_RESTART_AFTER_SECONDS,
                }),
              ),
            );
          }
          if (yield* isAlive) {
            return alreadyRunning;
          }
          yield* Effect.scoped(
            Effect.gen(function* () {
              const proc = yield* sandbox.start(argv, { env });
              yield* Effect.addFinalizer((exit) =>
                Exit.isFailure(exit) ? Effect.ignore(proc.kill()) : Effect.void,
              );
              yield* sandbox.exec(buildT3LinkThenServeCheckArgv(processInput)).pipe(
                Effect.filterOrFail(
                  (started) => started.exitCode === 0,
                  () =>
                    new DaytonaV2BootstrapError({
                      step: "start_t3",
                      providerInstanceId,
                      externalId,
                      detail: SERVER_PID_MISSING_DETAIL,
                    }),
                ),
                Effect.retry({
                  times: SERVER_PID_WAIT_CHECKS,
                  schedule: Schedule.spaced(Duration.millis(500)),
                  while: (error) =>
                    isDaytonaV2BootstrapError(error) && error.detail === SERVER_PID_MISSING_DETAIL,
                }),
              );
            }),
          ).pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError((cause) =>
              isDaytonaV2BootstrapError(cause)
                ? cause
                : new DaytonaV2BootstrapError({
                    step: "start_t3",
                    providerInstanceId,
                    externalId,
                    cause,
                  }),
            ),
          );
          return { environmentId: input.environmentId, externalId, archilMounted };
        });

        // One call at a time checks and starts the process. Without the lock two calls could
        // both find none running and each start one.
        const takeLock = runLinkStep(sandbox.exec(buildT3LinkThenServeLockArgv(processInput))).pipe(
          Effect.filterOrFail(
            (taken) => taken.exitCode === 0,
            () =>
              new DaytonaV2BootstrapError({
                step: "connect_link",
                providerInstanceId,
                externalId,
                detail: LINK_LOCK_BUSY_DETAIL,
              }),
          ),
          Effect.retry({
            times: LINK_LOCK_WAIT_SECONDS,
            schedule: Schedule.spaced(Duration.seconds(1)),
            while: (error) => error.detail === LINK_LOCK_BUSY_DETAIL,
          }),
        );
        return yield* Effect.acquireUseRelease(
          takeLock,
          () => start,
          () =>
            Effect.ignore(
              runLinkStep(
                sandbox.exec(buildT3LinkThenServeLockArgv({ ...processInput, release: true })),
              ),
            ),
        );
      },
    ),

    startT3Server: Effect.fn("DaytonaV2SandboxBootstrap.startT3Server")(function* (input) {
      const { providerInstanceId, externalId } = input.target;
      const { sandbox, runtimeContext } = yield* resolveSandboxHandle(input.target);
      const { mountPath, archilMounted } = yield* prepareDirsAndMountArchil({
        target: input.target,
        sandbox,
        runtimeContext,
        environmentId: input.environmentId,
        ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
        ...(input.sharedMountPath === undefined ? {} : { sharedMountPath: input.sharedMountPath }),
        ...(input.archil === undefined ? {} : { archil: input.archil }),
        ...(input.archilMountTimeoutMs === undefined
          ? {}
          : { archilMountTimeoutMs: input.archilMountTimeoutMs }),
      });

      const t3ProcessId = yield* Effect.scoped(
        sandbox
          .start(
            buildT3ServerArgv({
              environmentId: input.environmentId,
              ...(input.port === undefined ? {} : { port: input.port }),
              ...(input.localStateRoot === undefined
                ? {}
                : { localStateRoot: input.localStateRoot }),
            }),
            {
              env: {
                ...buildSandboxContainerEnv({
                  ...input,
                  sharedMountPath: mountPath,
                }),
              },
            },
          )
          .pipe(
            Effect.map((proc) => proc.id),
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.mapError(
              (cause) =>
                new DaytonaV2BootstrapError({
                  step: "start_t3",
                  providerInstanceId,
                  externalId,
                  cause,
                }),
            ),
          ),
      );

      return {
        environmentId: input.environmentId,
        externalId,
        t3ProcessId,
        archilMounted,
      };
    }),
  });
});

export const layer = Layer.effect(DaytonaV2SandboxBootstrap, makeBootstrap);

/**
 * `SandboxProvisioner` for one Daytona project: every account gets a sandbox there, linked by a
 * link-then-serve process. `processEnv` and the link token reach only that process, not the sandbox's own env.
 */
export const layerProvisioner = (options: {
  readonly providerInstanceId: string;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly image?: string;
  readonly processEnv?: Readonly<Record<string, string>>;
  readonly secrets?: ReadonlyArray<string>;
}) =>
  Layer.effect(
    SandboxProvisioner,
    Effect.gen(function* () {
      const bootstrap = yield* DaytonaV2SandboxBootstrap;
      return SandboxProvisioner.of({
        createRequest: ({ userId, environmentId }) =>
          buildPlanaDaytonaCreateRequest({
            providerInstanceId: options.providerInstanceId,
            ownerUserId: userId,
            environmentId,
            orgId: options.orgId,
            relayUrl: options.relayUrl,
            ...(options.image === undefined ? {} : { image: options.image }),
            ...(options.secrets === undefined ? {} : { secrets: options.secrets }),
          }),
        startLink: Effect.fn("SandboxProvisioner.startLink")(
          ({ environmentId, ref, linked, linkToken }) =>
            bootstrap
              .bootstrapAndStartLink({
                target: ref,
                environmentId,
                orgId: options.orgId,
                relayUrl: options.relayUrl,
                linkToken,
                linked,
                ...(options.processEnv === undefined ? {} : { extraEnv: options.processEnv }),
              })
              .pipe(Effect.asVoid),
        ),
      });
    }),
  );
