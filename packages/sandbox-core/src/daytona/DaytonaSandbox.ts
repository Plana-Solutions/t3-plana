import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type * as DaytonaSandboxes from "@distilled.cloud/daytona-v2/sandboxes";
import type { EnvironmentId } from "@t3tools/contracts";
import type { EnvironmentWakeTarget } from "@t3tools/contracts/sandbox";
import * as Alchemy from "alchemy";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export const DAYTONA_V2_ENVIRONMENT_LABEL = "t3.environment_id";
/**
 * The relay account that may wake the sandbox. An environment id is self-asserted when an
 * account links an environment, so the id alone does not prove who owns the sandbox.
 */
export const DAYTONA_V2_OWNER_LABEL = "t3.user_id";
export const DAYTONA_V2_DEFAULT_REGION = "us-east-ash-1";
export const DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS = 300;
export const DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS = 86_400;
const DAYTONA_V2_DEFAULT_WAKE_TIMEOUT_MS = 30_000;
const DAYTONA_V2_DEFAULT_WAKE_POLL_INTERVAL_MS = 200;

export type DaytonaV2SandboxStatus = DaytonaSandboxes.SandboxStatus;

export interface DaytonaSandboxStorageMount {
  readonly mountPath: string;
  readonly readOnly?: boolean;
}

export interface DaytonaSandboxCreateInput {
  readonly environmentId: EnvironmentId;
  readonly region?: string;
  readonly image?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly idleTimeoutSeconds?: number;
  readonly persistent?: boolean;
  readonly storageMounts?: ReadonlyArray<DaytonaSandboxStorageMount>;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface DaytonaSandboxOptions {
  readonly defaultRegion: string;
  readonly defaultImage?: string;
  readonly defaultIdleTimeoutSeconds: number;
  readonly defaultMaxSessionTimeoutSeconds: number;
  readonly defaultWakeTimeoutMs: number;
  readonly wakePollIntervalMs: number;
}

const defaultOptions: DaytonaSandboxOptions = {
  defaultRegion: DAYTONA_V2_DEFAULT_REGION,
  defaultIdleTimeoutSeconds: DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
  defaultMaxSessionTimeoutSeconds: DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
  defaultWakeTimeoutMs: DAYTONA_V2_DEFAULT_WAKE_TIMEOUT_MS,
  wakePollIntervalMs: DAYTONA_V2_DEFAULT_WAKE_POLL_INTERVAL_MS,
};

const DaytonaSandboxOperation = Schema.Literals(["lookup", "create", "get"]);

const DaytonaSandboxWakeErrorReason = Schema.Literals([
  "timeout",
  "invalid_state",
  "provider_failure",
]);

export class DaytonaSandboxNotFoundError extends Schema.TaggedError<DaytonaSandboxNotFoundError>()(
  "DaytonaSandboxNotFoundError",
  {
    externalId: Schema.String,
    environmentId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.environmentId
      ? `Daytona sandbox '${this.externalId}' for environment '${this.environmentId}' was not found`
      : `Daytona sandbox '${this.externalId}' was not found`;
  }
}

export class DaytonaSandboxConflictError extends Schema.TaggedError<DaytonaSandboxConflictError>()(
  "DaytonaSandboxConflictError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Daytona sandbox for environment '${this.environmentId}' already exists`;
  }
}

export class DaytonaSandboxWakeError extends Schema.TaggedError<DaytonaSandboxWakeError>()(
  "DaytonaSandboxWakeError",
  {
    environmentId: Schema.String,
    externalId: Schema.String,
    reason: DaytonaSandboxWakeErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Daytona sandbox '${this.externalId}' for environment '${this.environmentId}' failed to wake: ${this.reason}`;
  }
}

export class DaytonaSandboxError extends Schema.TaggedError<DaytonaSandboxError>()(
  "DaytonaSandboxError",
  {
    operation: DaytonaSandboxOperation,
    environmentId: Schema.optionalKey(Schema.String),
    externalId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.environmentId ?? this.externalId ?? "unknown";
    return `Daytona sandbox ${this.operation} failed for '${target}'`;
  }
}

export const isDaytonaSandboxNotFoundError = Schema.is(DaytonaSandboxNotFoundError);
export const isDaytonaSandboxConflictError = Schema.is(DaytonaSandboxConflictError);
export const isDaytonaSandboxWakeError = Schema.is(DaytonaSandboxWakeError);

export class DaytonaSandbox extends Context.Service<
  DaytonaSandbox,
  {
    readonly findByEnvironment: (
      target: EnvironmentWakeTarget,
    ) => Effect.Effect<Option.Option<string>, DaytonaSandboxError>;
    readonly create: (
      input: DaytonaSandboxCreateInput,
    ) => Effect.Effect<
      { readonly externalId: string },
      DaytonaSandboxConflictError | DaytonaSandboxError
    >;
    readonly get: (
      externalId: string,
    ) => Effect.Effect<
      DaytonaV2.ScopedDaytonaV2Sandbox,
      DaytonaSandboxNotFoundError | DaytonaSandboxError
    >;
    readonly wake: (input: {
      readonly environmentId: string;
      readonly externalId: string;
      readonly timeoutMs?: number;
    }) => Effect.Effect<
      { readonly outcome: "already_running" | "woken" },
      DaytonaSandboxNotFoundError | DaytonaSandboxWakeError
    >;
  }
>()("@t3tools/sandbox-core/daytona/DaytonaSandbox") {}

const GONE_STATUSES = new Set(["deleting", "deleted", "lost"]);

const KNOWN_STATUSES = new Set<string>([
  "queued",
  "pending",
  "assigned",
  "booting",
  "running",
  "pausing",
  "paused",
  "stopping",
  "stopped",
  "deleting",
  "deleted",
  "failed",
  "lost",
]);

function normalizeStatus(status: string): DaytonaV2SandboxStatus {
  return KNOWN_STATUSES.has(status) ? (status as DaytonaV2SandboxStatus) : "failed";
}

function isTerminalWakeFailureStatus(status: DaytonaV2SandboxStatus): boolean {
  return status === "failed" || status === "lost" || status === "deleting" || status === "deleted";
}

function makeWithRuntime(
  client: DaytonaV2.CreateSandboxClient,
  runtimeContext: Alchemy.BaseRuntimeContext,
  overrides: Partial<DaytonaSandboxOptions> = {},
): DaytonaSandbox["Service"] {
  const config: DaytonaSandboxOptions = { ...defaultOptions, ...overrides };
  const inRuntime = <A, E>(eff: Effect.Effect<A, E, Alchemy.RuntimeContext>) =>
    eff.pipe(Effect.provideService(Alchemy.RuntimeContext, runtimeContext));

  const findByEnvironment = Effect.fn("DaytonaSandbox.findByEnvironment")(function* (
    target: EnvironmentWakeTarget,
  ) {
    const labels = {
      [DAYTONA_V2_ENVIRONMENT_LABEL]: target.environmentId,
      [DAYTONA_V2_OWNER_LABEL]: target.userId,
    };
    const page = yield* inRuntime(client.search({ labels })).pipe(
      Effect.mapError(
        (cause) =>
          new DaytonaSandboxError({
            operation: "lookup",
            environmentId: target.environmentId,
            cause,
          }),
      ),
    );
    // Checked here as well: how the search combines several labels is Daytona's rule,
    // and ownership must not depend on it.
    const sandbox = page.sandboxes.find(
      (s) =>
        !GONE_STATUSES.has(s.status) &&
        Object.entries(labels).every(([key, value]) => s.labels?.[key] === value),
    );
    return sandbox === undefined ? Option.none() : Option.some(sandbox.id);
  });

  const create = Effect.fn("DaytonaSandbox.create")(function* (
    input: DaytonaSandboxCreateInput,
  ): Effect.fn.Return<
    { readonly externalId: string },
    DaytonaSandboxConflictError | DaytonaSandboxError
  > {
    const regionId = input.region ?? config.defaultRegion;
    const image = input.image ?? config.defaultImage;
    const sandbox = yield* inRuntime(
      client.create({
        name: input.environmentId,
        region_id: regionId,
        region: regionId,
        ...(image === undefined ? {} : { image }),
        ports: [],
        persistent: input.persistent ?? true,
        lifecycle_policy: {
          idle_expiry_seconds: input.idleTimeoutSeconds ?? config.defaultIdleTimeoutSeconds,
          on_idle_timeout: "pause",
          on_timeout: "pause",
          timeout_seconds: config.defaultMaxSessionTimeoutSeconds,
          wake_on_request: false,
        },
        ...(input.env === undefined ? {} : { env: { ...input.env } }),
        labels: {
          ...input.labels,
          [DAYTONA_V2_ENVIRONMENT_LABEL]: input.environmentId,
        },
      }),
    ).pipe(
      Effect.catchTags({
        Conflict: (cause) =>
          Effect.fail(
            new DaytonaSandboxConflictError({
              environmentId: input.environmentId,
              cause,
            }),
          ),
      }),
      Effect.mapError((cause) =>
        isDaytonaSandboxConflictError(cause)
          ? cause
          : new DaytonaSandboxError({
              operation: "create",
              environmentId: input.environmentId,
              cause,
            }),
      ),
    );
    return { externalId: sandbox.sandboxId };
  });

  const get = Effect.fn("DaytonaSandbox.get")(function* (
    externalId: string,
  ): Effect.fn.Return<
    DaytonaV2.ScopedDaytonaV2Sandbox,
    DaytonaSandboxNotFoundError | DaytonaSandboxError
  > {
    const sandbox = yield* inRuntime(client.get(externalId)).pipe(
      Effect.catchTags({
        NotFound: (cause) => Effect.fail(new DaytonaSandboxNotFoundError({ externalId, cause })),
        Gone: (cause) => Effect.fail(new DaytonaSandboxNotFoundError({ externalId, cause })),
      }),
      Effect.mapError((cause) =>
        isDaytonaSandboxNotFoundError(cause)
          ? cause
          : new DaytonaSandboxError({ operation: "get", externalId, cause }),
      ),
    );
    if (sandbox === undefined) {
      return yield* new DaytonaSandboxNotFoundError({ externalId });
    }
    return sandbox;
  });

  // Bounds the whole wake, the reads before the resume included, so a caller can budget for it.
  const withWakeDeadline = <E, R>(
    effect: Effect.Effect<{ readonly outcome: "already_running" | "woken" }, E, R>,
    input: {
      readonly environmentId: string;
      readonly externalId: string;
      readonly timeoutMs?: number;
    },
  ) =>
    effect.pipe(
      Effect.timeoutOption(Duration.millis(input.timeoutMs ?? config.defaultWakeTimeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new DaytonaSandboxWakeError({
                environmentId: input.environmentId,
                externalId: input.externalId,
                reason: "timeout",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const wake = Effect.fn("DaytonaSandbox.wake")(function* (input: {
    readonly environmentId: string;
    readonly externalId: string;
    readonly timeoutMs?: number;
  }): Effect.fn.Return<
    { readonly outcome: "already_running" | "woken" },
    DaytonaSandboxNotFoundError | DaytonaSandboxWakeError
  > {
    const timeoutMs = input.timeoutMs ?? config.defaultWakeTimeoutMs;
    const clampedWaitMs = Math.min(60_000, Math.max(1, Math.floor(timeoutMs)));
    const mapWakeErrors = <A>(
      effect: Effect.Effect<
        A,
        | DaytonaSandboxes.GetSandboxError
        | DaytonaSandboxes.ResumeSandboxError
        | DaytonaSandboxes.StartSandboxError
        | DaytonaV2.NameOutsidePrefix,
        Alchemy.RuntimeContext
      >,
    ) =>
      inRuntime(effect).pipe(
        Effect.catchTags({
          NotFound: (cause) =>
            Effect.fail(
              new DaytonaSandboxNotFoundError({
                environmentId: input.environmentId,
                externalId: input.externalId,
                cause,
              }),
            ),
          Gone: (cause) =>
            Effect.fail(
              new DaytonaSandboxNotFoundError({
                environmentId: input.environmentId,
                externalId: input.externalId,
                cause,
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isDaytonaSandboxNotFoundError(cause)
            ? cause
            : new DaytonaSandboxWakeError({
                environmentId: input.environmentId,
                externalId: input.externalId,
                reason: "provider_failure",
                cause,
              }),
        ),
      );

    const handle = yield* mapWakeErrors(client.get(input.externalId));
    if (handle === undefined) {
      return yield* new DaytonaSandboxNotFoundError({
        environmentId: input.environmentId,
        externalId: input.externalId,
      });
    }

    const initial = yield* mapWakeErrors(handle.getSandbox());
    const initialStatus = normalizeStatus(initial.status);
    if (initialStatus === "running") {
      return { outcome: "already_running" as const };
    }

    let currentStatus: DaytonaV2SandboxStatus = initialStatus;
    let resumeIssued = false;
    let startIssued = false;

    const pollStep = Effect.gen(function* () {
      switch (currentStatus) {
        case "running":
          return currentStatus;
        case "failed":
        case "lost":
        case "deleting":
        case "deleted":
          return yield* new DaytonaSandboxWakeError({
            environmentId: input.environmentId,
            externalId: input.externalId,
            reason: "invalid_state",
          });
        case "paused":
          if (!resumeIssued) {
            resumeIssued = true;
            const op = yield* mapWakeErrors(handle.resumeSandbox());
            currentStatus = normalizeStatus(op.status);
            if (currentStatus === "running" || isTerminalWakeFailureStatus(currentStatus)) {
              return currentStatus;
            }
            // After issuing resume, go straight into Daytona's server-side `wait=running` long-poll.
            const waited = yield* mapWakeErrors(
              handle.getSandbox({ wait: "running", timeout_ms: clampedWaitMs }),
            );
            currentStatus = normalizeStatus(waited.status);
            return currentStatus;
          }
          break;
        case "stopped":
          if (!startIssued) {
            startIssued = true;
            const op = yield* mapWakeErrors(handle.startSandbox());
            currentStatus = normalizeStatus(op.status);
            if (currentStatus === "running" || isTerminalWakeFailureStatus(currentStatus)) {
              return currentStatus;
            }
            const waited = yield* mapWakeErrors(
              handle.getSandbox({ wait: "running", timeout_ms: clampedWaitMs }),
            );
            currentStatus = normalizeStatus(waited.status);
            return currentStatus;
          }
          break;
        case "queued":
        case "pending":
        case "assigned":
        case "booting":
        case "pausing":
        case "stopping":
          break;
      }
      const next = yield* mapWakeErrors(
        handle.getSandbox(
          resumeIssued || startIssued ? { wait: "running", timeout_ms: clampedWaitMs } : undefined,
        ),
      );
      currentStatus = normalizeStatus(next.status);
      return currentStatus;
    });

    const finalStatus = yield* pollStep.pipe(
      Effect.repeat({
        schedule: Schedule.spaced(Duration.millis(config.wakePollIntervalMs)),
        until: (status) => status === "running" || isTerminalWakeFailureStatus(status),
      }),
    );
    if (finalStatus !== "running") {
      return yield* new DaytonaSandboxWakeError({
        environmentId: input.environmentId,
        externalId: input.externalId,
        reason: "invalid_state",
      });
    }
    return { outcome: "woken" as const };
  }, withWakeDeadline);

  return DaytonaSandbox.of({
    findByEnvironment,
    create,
    get,
    wake,
  });
}

export const layer = (
  client: DaytonaV2.CreateSandboxClient,
  overrides: Partial<DaytonaSandboxOptions> = {},
) =>
  Layer.effect(
    DaytonaSandbox,
    Effect.map(Alchemy.RuntimeContext, (runtimeContext) =>
      makeWithRuntime(client, runtimeContext, overrides),
    ),
  );
