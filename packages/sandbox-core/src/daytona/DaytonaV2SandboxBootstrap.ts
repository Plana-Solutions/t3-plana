import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  PLANA_SHARED_MOUNT_PATH,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3ConnectLinkArgv,
  buildT3LinkThenServeArgv,
  buildT3LinkThenServeLockArgv,
  isConnectLinkAuthorizedWithoutPrompt,
  linkThenServePromptPath,
  parseConnectLinkPrompt,
  sandboxStateBaseDir,
  type ConnectLinkPrompt,
  type SandboxContainerEnvInput,
} from "../bootstrap/sandboxBlueprint.ts";
import { SandboxProvisioner } from "../wake/SandboxWakeWorker.ts";
import * as DaytonaSandbox from "./DaytonaSandbox.ts";

const DaytonaV2BootstrapStep = Schema.Literals([
  "resolve_sandbox",
  "create_dirs",
  "write_environment_id",
  "connect_link",
]);
type DaytonaV2BootstrapStep = typeof DaytonaV2BootstrapStep.Type;

const DaytonaV2BootstrapErrorReason = Schema.Literals([
  "sandbox_not_found",
  "environment_id_mismatch",
  "prompt_timeout",
  "exited_before_prompt",
  "lock_busy",
  "provider_failure",
]);

export class DaytonaV2BootstrapError extends Schema.TaggedError<DaytonaV2BootstrapError>()(
  "DaytonaV2BootstrapError",
  {
    step: DaytonaV2BootstrapStep,
    externalId: Schema.String,
    reason: DaytonaV2BootstrapErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Daytona v2 sandbox '${this.externalId}' bootstrap failed at '${this.step}': ${this.reason}`;
  }
}

const isDaytonaV2BootstrapError = Schema.is(DaytonaV2BootstrapError);

/**
 * What a running link-then-serve process told its first caller, kept in the sandbox for later
 * calls: its approval prompt, or neither field when it was authorized without one.
 */
const StoredLinkPrompt = Schema.Struct({
  createdAtMs: Schema.Number,
  linkProcessId: Schema.String,
  verificationUri: Schema.optional(Schema.String),
  userCode: Schema.optional(Schema.String),
});
const StoredLinkPromptJson = Schema.fromJsonString(StoredLinkPrompt);
const decodeStoredLinkPrompt = Schema.decodeUnknownOption(StoredLinkPromptJson);
const encodeStoredLinkPrompt = Schema.encodeEffect(StoredLinkPromptJson);

/**
 * A device code lasts 10 minutes. Past this age a process that is still not linked is replaced,
 * so an account that removed its link gets a new code instead of the old one forever.
 */
const STORED_LINK_PROMPT_MAX_AGE_MS = 15 * 60_000;

/** A call holds the lock for the prompt wait (15 s by default) plus a few sandbox calls. */
const LINK_LOCK_WAIT_SECONDS = 30;

export interface DaytonaV2SandboxLinkRequest extends SandboxContainerEnvInput {
  readonly externalId: string;
  readonly linkPromptTimeoutMs?: number;
  /**
   * Run link and server as one process: after the account approves, the link process becomes the
   * server. A call while that process is alive returns its prompt again and starts nothing, so a
   * caller can poll; a dead or expired one is replaced.
   */
  readonly thenServe?: {
    /** The only account whose approval may start the server. */
    readonly ownerUserId: string;
    /**
     * The relay holds this sandbox's link, so a live process is the server: it is left alone
     * however old it is, and only a dead one is started again.
     */
    readonly linked?: boolean;
  };
}

/**
 * `needs_approval`: the link process waits for its device code to be approved. `authorized`
 * (only with `thenServe`): the sandbox already held a credential, so no code was shown and the
 * process is the server or about to become it.
 */
export type DaytonaV2SandboxLinkResult =
  | ({
      readonly environmentId: EnvironmentId;
      readonly externalId: string;
      readonly status: "needs_approval";
      readonly linkProcessId: string;
    } & ConnectLinkPrompt)
  | {
      readonly environmentId: EnvironmentId;
      readonly externalId: string;
      readonly status: "authorized";
    };

const isLinkThenServeProcess = (
  proc: { readonly argv?: readonly string[] | null | undefined },
  baseDir: string,
) => {
  const quotedBaseDir = `'${baseDir.replaceAll("'", `'\\''`)}'`;
  return (
    proc.argv?.[0] === "bash" && proc.argv[2]?.includes(`'--base-dir' ${quotedBaseDir}`) === true
  );
};

/**
 * Daytona-native bootstrapper built on `DaytonaSandbox`:
 * runs `t3 connect link --headless` for initial Clerk device-auth linking, or runs
 * link-then-serve so approval transitions straight into `t3`.
 */
export class DaytonaV2SandboxBootstrap extends Context.Service<
  DaytonaV2SandboxBootstrap,
  {
    readonly bootstrapAndStartLink: (
      input: DaytonaV2SandboxLinkRequest,
    ) => Effect.Effect<DaytonaV2SandboxLinkResult, DaytonaV2BootstrapError>;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap") {}

const makeBootstrap = Effect.gen(function* () {
  const daytona = yield* DaytonaSandbox.DaytonaSandbox;
  const runtimeContext = yield* Alchemy.RuntimeContext;
  const inRuntime = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
    eff.pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));

  // Sub-step helper covered by the enclosing bootstrapAndStartLink span.
  const resolveSandboxHandle = Effect.fnUntraced(function* (externalId: string) {
    return yield* daytona.get(externalId).pipe(
      Effect.catchTags({
        DaytonaSandboxNotFoundError: (cause) =>
          Effect.fail(
            new DaytonaV2BootstrapError({
              step: "resolve_sandbox",
              externalId,
              reason: "sandbox_not_found",
              cause,
            }),
          ),
        DaytonaSandboxError: (cause) =>
          Effect.fail(
            new DaytonaV2BootstrapError({
              step: "resolve_sandbox",
              externalId,
              reason: "provider_failure",
              cause,
            }),
          ),
      }),
    );
  });

  // Sub-step helper covered by the enclosing bootstrapAndStartLink span.
  const prepareDirs = Effect.fnUntraced(function* (input: {
    readonly externalId: string;
    readonly sandbox: DaytonaV2.ScopedDaytonaV2Sandbox;
    readonly environmentId: EnvironmentId;
    readonly localStateRoot?: string;
    readonly sharedMountPath?: string;
  }) {
    const { externalId } = input;
    const mapStep =
      (step: DaytonaV2BootstrapStep) =>
      <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
        inRuntime(eff).pipe(
          Effect.mapError(
            (cause) =>
              new DaytonaV2BootstrapError({
                step,
                externalId,
                reason: "provider_failure",
                cause,
              }),
          ),
        );

    const stateDir = `${sandboxStateBaseDir(input.environmentId, input.localStateRoot)}/userdata`;
    const mountPath = input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH;

    yield* mapStep("create_dirs")(
      Effect.all([input.sandbox.files.makeDir(stateDir), input.sandbox.files.makeDir(mountPath)]),
    );

    // `t3` adopts this id instead of generating one, so it links under the provisioned id.
    const environmentIdPath = `${stateDir}/environment-id`;
    const persistedEnvironmentId = yield* mapStep("write_environment_id")(
      input.sandbox.files.readText(environmentIdPath).pipe(
        Effect.map((text) => text.trim()),
        Effect.catchTags({ FileNotFound: () => Effect.succeed("") }),
      ),
    );
    if (persistedEnvironmentId === "") {
      yield* mapStep("write_environment_id")(
        input.sandbox.files.write(environmentIdPath, `${input.environmentId}\n`),
      );
    } else if (persistedEnvironmentId !== input.environmentId) {
      return yield* new DaytonaV2BootstrapError({
        step: "write_environment_id",
        externalId,
        reason: "environment_id_mismatch",
      });
    }

    return { mountPath };
  });

  return DaytonaV2SandboxBootstrap.of({
    bootstrapAndStartLink: Effect.fn("DaytonaV2SandboxBootstrap.bootstrapAndStartLink")(
      function* (input) {
        const { externalId } = input;
        const sandbox = yield* resolveSandboxHandle(externalId);
        const { mountPath } = yield* prepareDirs({
          externalId,
          sandbox,
          environmentId: input.environmentId,
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
          ...(input.sharedMountPath === undefined
            ? {}
            : { sharedMountPath: input.sharedMountPath }),
        });

        const promptTimeoutMs = input.linkPromptTimeoutMs ?? 15_000;
        const processInput = {
          environmentId: input.environmentId,
          ...(input.port === undefined ? {} : { port: input.port }),
          ...(input.localStateRoot === undefined ? {} : { localStateRoot: input.localStateRoot }),
        };
        const mapLinkError = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
          inRuntime(eff).pipe(
            Effect.mapError(
              (cause) =>
                new DaytonaV2BootstrapError({
                  step: "connect_link",
                  externalId,
                  reason: "provider_failure",
                  cause,
                }),
            ),
          );

        const base = { environmentId: input.environmentId, externalId };
        const thenServe = input.thenServe;
        const promptPath = linkThenServePromptPath(processInput);
        const baseDir = sandboxStateBaseDir(input.environmentId, input.localStateRoot);

        const findRunningLinkProcess = Effect.gen(function* () {
          const stored = yield* mapLinkError(
            sandbox.files
              .readText(promptPath)
              .pipe(
                Effect.map(decodeStoredLinkPrompt),
                Effect.catchTags({ FileNotFound: () => Effect.succeedNone }),
              ),
          );
          if (Option.isSome(stored)) {
            const proc = yield* mapLinkError(
              sandbox.processes
                .getProcess({ id: stored.value.linkProcessId })
                .pipe(Effect.catchTags({ ProcessNotFound: () => Effect.undefined })),
            );
            if (proc !== undefined && proc.state === "running") {
              return { stored, runningProcessId: proc.id };
            }
          }
          const running = yield* mapLinkError(
            sandbox.processes.listProcesses({ state: "running" }),
          );
          const matching = running.items.find((proc) => isLinkThenServeProcess(proc, baseDir));
          return { stored, runningProcessId: matching?.id };
        });

        // Sub-step helper covered by the enclosing bootstrapAndStartLink span.
        const stopLinkProcess = Effect.fnUntraced(function* (
          runningProcessId: string | undefined,
          hasStoredPrompt: boolean,
        ) {
          if (runningProcessId !== undefined) {
            yield* mapLinkError(
              sandbox.processes.signalProcess({ id: runningProcessId, signal: "SIGTERM" }).pipe(
                Effect.catchTags({
                  ProcessNotFound: () => Effect.void,
                  ProcessTerminal: () => Effect.void,
                }),
                Effect.asVoid,
              ),
            );
          }
          if (hasStoredPrompt) {
            yield* mapLinkError(
              sandbox.files
                .remove(promptPath)
                .pipe(Effect.catchTags({ FileNotFound: () => Effect.void })),
            );
          }
        });

        const startLink = Effect.gen(function* () {
          if (thenServe) {
            const { stored, runningProcessId } = yield* findRunningLinkProcess;
            if (runningProcessId !== undefined) {
              if (thenServe.linked) {
                return { ...base, status: "authorized" as const };
              }
              const now = yield* Clock.currentTimeMillis;
              if (
                Option.isSome(stored) &&
                now - stored.value.createdAtMs < STORED_LINK_PROMPT_MAX_AGE_MS
              ) {
                const { linkProcessId, verificationUri, userCode } = stored.value;
                return verificationUri === undefined || userCode === undefined
                  ? { ...base, status: "authorized" as const }
                  : {
                      ...base,
                      status: "needs_approval" as const,
                      linkProcessId,
                      verificationUri,
                      userCode,
                    };
              }
            }
            yield* stopLinkProcess(runningProcessId, Option.isSome(stored));
          }

          // On success, closing the scope detaches from the stream while the process keeps
          // running. On failure the process is killed so a retry does not race it.
          const { linkProcessId, prompt } = yield* Effect.scoped(
            Effect.gen(function* () {
              const proc = yield* sandbox.start(
                thenServe
                  ? buildT3LinkThenServeArgv({
                      ...processInput,
                      ownerUserId: thenServe.ownerUserId,
                    })
                  : buildT3ConnectLinkArgv(processInput),
                {
                  env: {
                    ...buildSandboxContainerEnv({
                      ...input,
                      sharedMountPath: mountPath,
                    }),
                  },
                },
              );
              yield* Effect.addFinalizer((exit) =>
                Exit.isFailure(exit) ? Effect.ignore(proc.kill()) : Effect.void,
              );

              const parsedOption = yield* proc.output.pipe(
                Stream.map((chunk) => chunk.data),
                Stream.decodeText(),
                Stream.scan(
                  () => "",
                  (acc, text) => acc + text,
                ),
                Stream.map(
                  (text) =>
                    parseConnectLinkPrompt(text) ??
                    // With a credential already in the state dir the CLI prints no prompt and
                    // the process goes straight on to serve.
                    (thenServe && isConnectLinkAuthorizedWithoutPrompt(text)
                      ? ("authorized" as const)
                      : undefined),
                ),
                Stream.filter(
                  (outcome): outcome is ConnectLinkPrompt | "authorized" => outcome !== undefined,
                ),
                Stream.runHead,
                Effect.timeoutOption(Duration.millis(promptTimeoutMs)),
              );

              if (Option.isNone(parsedOption)) {
                return yield* new DaytonaV2BootstrapError({
                  step: "connect_link",
                  externalId,
                  reason: "prompt_timeout",
                });
              }
              if (Option.isNone(parsedOption.value)) {
                return yield* new DaytonaV2BootstrapError({
                  step: "connect_link",
                  externalId,
                  reason: "exited_before_prompt",
                });
              }

              const outcome = parsedOption.value.value;
              return { linkProcessId: proc.id, prompt: outcome === "authorized" ? null : outcome };
            }).pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.mapError((cause) =>
                isDaytonaV2BootstrapError(cause)
                  ? cause
                  : new DaytonaV2BootstrapError({
                      step: "connect_link",
                      externalId,
                      reason: "provider_failure",
                      cause,
                    }),
              ),
            ),
          );

          if (thenServe) {
            const createdAtMs = yield* Clock.currentTimeMillis;
            yield* mapLinkError(
              encodeStoredLinkPrompt({ createdAtMs, linkProcessId, ...prompt }).pipe(
                Effect.flatMap((json) => sandbox.files.write(promptPath, json)),
              ),
            );
          }

          return prompt === null
            ? { ...base, status: "authorized" as const }
            : { ...base, status: "needs_approval" as const, linkProcessId, ...prompt };
        });

        if (!thenServe) {
          return yield* startLink;
        }
        // One call at a time checks, starts and records the process. Without the lock two calls
        // could both find none running, and each would stop the other's.
        const takeLock = mapLinkError(
          sandbox.exec(buildT3LinkThenServeLockArgv(processInput)),
        ).pipe(
          Effect.filterOrFail(
            (taken) => taken.exitCode === 0,
            () =>
              new DaytonaV2BootstrapError({
                step: "connect_link",
                externalId,
                reason: "lock_busy",
              }),
          ),
          Effect.retry({
            times: LINK_LOCK_WAIT_SECONDS,
            schedule: Schedule.spaced(Duration.seconds(1)),
            while: (error) => error.reason === "lock_busy",
          }),
        );
        return yield* Effect.acquireUseRelease(
          takeLock,
          () => startLink,
          () =>
            Effect.ignore(
              mapLinkError(
                sandbox.exec(buildT3LinkThenServeLockArgv({ ...processInput, release: true })),
              ),
            ),
        );
      },
    ),
  });
});

export const layer = Layer.effect(DaytonaV2SandboxBootstrap, makeBootstrap);

/**
 * `SandboxProvisioner` for one Daytona project: every account gets a sandbox there, linked by a
 * link-then-serve process. `processEnv` reaches only that process, not the sandbox's own env.
 */
export const layerProvisioner = (options: {
  readonly orgId: string;
  readonly relayUrl: string;
  readonly image?: string;
  readonly processEnv?: Readonly<Record<string, string>>;
}) =>
  Layer.effect(
    SandboxProvisioner,
    Effect.gen(function* () {
      const bootstrap = yield* DaytonaV2SandboxBootstrap;
      return SandboxProvisioner.of({
        createRequest: ({ userId, environmentId }) =>
          buildPlanaDaytonaCreateRequest({
            ownerUserId: userId,
            environmentId,
            orgId: options.orgId,
            relayUrl: options.relayUrl,
            ...(options.image === undefined ? {} : { image: options.image }),
          }),
        startLink: Effect.fn("SandboxProvisioner.startLink")(
          ({ userId, environmentId, externalId, linked }) =>
            bootstrap.bootstrapAndStartLink({
              externalId,
              environmentId,
              orgId: options.orgId,
              relayUrl: options.relayUrl,
              thenServe: { ownerUserId: userId, linked },
              ...(options.processEnv === undefined ? {} : { extraEnv: options.processEnv }),
            }),
        ),
      });
    }),
  );
