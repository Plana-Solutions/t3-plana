// T3 ingest retains events and deduplicates retries by UUID.
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isCiEnvironment, isDoNotTrackSet } from "@t3tools/shared/otelEnvironment";
import type { ClientOs, PlanaFeedbackInput } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { getTelemetryIdentity, type TelemetryOwner } from "./Identify.ts";
import * as EventSink from "./EventSink.ts";
import { AgentTraceContext } from "./AgentTraceContext.ts";
import type { UsageService } from "../usage/UsageService.ts";
import * as PlanaAnalytics from "./PlanaAnalytics.ts";

type PendingEvent =
  | (PlanaAnalytics.PlanaEvent & {
      readonly plana: symbol;
      readonly anonymous?: never;
    })
  | {
      readonly plana?: never;
      readonly event: string;
      readonly properties?: Readonly<Record<string, unknown>>;
      /** Sent under its own id, without the install id, so it links to nothing else. */
      readonly anonymous?: true;
    };

type BufferedAnalyticsEvent = PendingEvent & {
  readonly uuid: string;
  readonly capturedAt: string;
};

interface DeliveryState {
  readonly failedBatch: ReadonlyArray<BufferedAnalyticsEvent>;
  readonly batchAttempts: number;
  readonly firstFailedAt: number;
  readonly failures: number;
  readonly retryAt: number;
}

// Retry delays shorter than this still wait for the next background check.
const FLUSH_INTERVAL_MS = 10_000;
// A hung send would hold the flush lock for the next background flush.
const SEND_TIMEOUT = "10 seconds";
// Quit and restart wait for this flush; events it cannot send in time are dropped.
const SHUTDOWN_FLUSH_TIMEOUT = "1 second";
// A failed batch is tried again until it has failed for this long. Ingest answers 503 when it
// cannot store a batch, and a broken Cloudflare location can take about 5 minutes to fail over.
// The waiting batch holds newer events back; `maxBufferedEvents` bounds them meanwhile.
const MAX_BATCH_RETRY_MS = 30 * 60_000;
const RETRY_BASE_DELAY_MS = 2_000;
// Clients can report any number of owner ids; past this many per observer, new ones
// are not sent. Each observer has its own cap, so client reports never crowd out the
// server's own.
const MAX_RECORDED_OWNERS = 1_000;
const RETRY_MAX_DELAY_MS = 300_000;
// These statuses reject the batch itself; unlike 408/429, retrying cannot help.
const REJECTED_BATCH_STATUSES = new Set([400, 401, 413]);

/** `random` is in [0, 1). */
function retryDelayMs(failures: number, random: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2 ** (failures - 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

const TelemetryEnvConfig = Config.all({
  ingestKey: Config.String("T3CODE_TELEMETRY_KEY").pipe(
    Config.withDefault("phc_XOWci4oZP4VvLiEyrFqkFjP4CZn55mjYYBMREK5Wd6m"),
  ),
  ingestHost: Config.String("T3CODE_TELEMETRY_HOST").pipe(
    Config.withDefault("https://ingest.t3.codes"),
  ),
  enabled: Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(Config.option),
  flushBatchSize: Config.Number("T3CODE_TELEMETRY_FLUSH_BATCH_SIZE").pipe(Config.withDefault(20)),
  maxBufferedEvents: Config.Number("T3CODE_TELEMETRY_MAX_BUFFERED_EVENTS").pipe(
    Config.withDefault(1_000),
  ),
  wslDistroName: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
});

// Users name or import their own distros, so only well-known families are reported.
const WSL_DISTRO_FAMILIES = [
  ["ubuntu", "Ubuntu"],
  ["debian", "Debian"],
  ["kali", "Kali"],
  ["opensuse", "openSUSE"],
  ["suse", "SUSE"],
  ["sles", "SUSE"],
  ["oraclelinux", "OracleLinux"],
  ["almalinux", "AlmaLinux"],
  ["rockylinux", "RockyLinux"],
  ["fedora", "Fedora"],
  ["archlinux", "Arch"],
  ["alpine", "Alpine"],
  ["nixos", "NixOS"],
  ["pengwin", "Pengwin"],
  ["docker-desktop", "docker-desktop"],
] as const;

const wslDistroFamily = (distroName: string): string | undefined => {
  const name = distroName.trim().toLowerCase();
  if (name === "") return undefined;
  return WSL_DISTRO_FAMILIES.find(([prefix]) => name.startsWith(prefix))?.[1] ?? "other";
};

// Importing the usage readers here would load the provider registry while its drivers initialize.
export class ModelRates extends Context.Service<
  ModelRates,
  Pick<UsageService["Service"], "prepareRates" | "cachedRates">
>()("t3/telemetry/AnalyticsService/ModelRates") {}

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Whether the event was queued to send; false when telemetry is off. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: {
        readonly anonymous?: boolean;
        readonly plana?: PlanaAnalytics.Attribution | undefined;
      },
    ) => Effect.Effect<boolean>;

    readonly feedbackScope?: Effect.Effect<string | undefined>;
    readonly feedbackAvailability?: Stream.Stream<string | undefined> | undefined;
    readonly submitFeedback?: (input: PlanaFeedbackInput) => Effect.Effect<boolean>;
    readonly planaBinding?: symbol | null;
    readonly planaBindings?: Stream.Stream<symbol> | undefined;
    readonly flush: Effect.Effect<void>;

    /**
     * Records `install.owner_observed` for each owner of this install that the
     * server read itself or a connecting client reported. Each owner is sent once
     * per server process, so reconnects and repeated reads are free.
     */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
  }
>()("t3/telemetry/AnalyticsService") {}

function serverOsFromNodePlatform(platform: string): ClientOs {
  switch (platform) {
    case "darwin":
      return "macOS";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    case "android":
      return "Android";
    default:
      return "other";
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const telemetryConfig = yield* TelemetryEnvConfig;
  const hostEnvironment = yield* HostProcess.Environment;
  const awaitingShellConsent = hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1";
  const enabledByDefault = !isCiEnvironment(hostEnvironment);
  const enabledAtStartup = Option.getOrElse(telemetryConfig.enabled, () => enabledByDefault);
  // A managed policy can switch analytics off over the environment, never on.
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const policyAllows = ManagedPolicy.deniedBy(policy, "telemetry") === undefined;
  const hosted =
    Boolean(hostEnvironment.T3CODE_ENVIRONMENT_ID?.trim()) ||
    hostEnvironment.T3CODE_RELAY_POLICY === "1";
  // A cached PATH does not establish consent from the current login shell.
  const telemetryEnabled = Effect.suspend(() => {
    if (!enabledAtStartup || !policyAllows || isDoNotTrackSet(hostEnvironment))
      return Effect.succeed(false);
    if (!awaitingShellConsent) return Effect.succeed(true);
    if (hostEnvironment.T3CODE_DESKTOP_SHELL_DISCOVERY_PENDING === "1")
      return Effect.succeed(false);
    const preference = hostEnvironment.T3CODE_TELEMETRY_ENABLED;
    return Config.Boolean("T3CODE_TELEMETRY_ENABLED").pipe(
      Config.withDefault(enabledByDefault),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({
          env: preference === undefined ? {} : { T3CODE_TELEMETRY_ENABLED: preference },
        }),
      ),
      Effect.orElseSucceed(() => false),
    );
  });
  const httpClient = yield* HttpClient.HttpClient;
  const sink = yield* EventSink.EventSink;
  const usage = yield* ModelRates;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const { distinctId, installId } = yield* getTelemetryIdentity;
  const crypto = yield* SecureRandom.SecureRandom;
  const bufferRef = yield* Ref.make<ReadonlyArray<BufferedAnalyticsEvent>>([]);
  const deliveryRef = yield* Ref.make<DeliveryState>({
    failedBatch: [],
    batchAttempts: 0,
    firstFailedAt: 0,
    failures: 0,
    retryAt: 0,
  });
  const recordedOwnersRef = yield* Ref.make<
    Readonly<Record<"server" | "client", ReadonlySet<string>>>
  >({ server: new Set(), client: new Set() });
  // The background flush and the shutdown flush must not send the same batch at once.
  const flushLock = yield* Semaphore.make(1);
  const clientType = serverConfig.mode === "desktop" ? "desktop-app" : "cli-web-client";
  const hostPlatform = yield* HostProcess.Platform;
  const hostArchitecture = yield* HostProcess.Architecture;
  const wslDistro = Option.getOrUndefined(
    Option.flatMapNullishOr(telemetryConfig.wslDistroName, wslDistroFamily),
  );

  const enqueueBufferedEvent = (uuid: string, pending: PendingEvent) =>
    Effect.flatMap(DateTime.now, (now) =>
      Ref.modify(bufferRef, (current) => {
        const appended = [...current, { ...pending, uuid, capturedAt: DateTime.formatIso(now) }];

        const next =
          appended.length > telemetryConfig.maxBufferedEvents
            ? appended.slice(appended.length - telemetryConfig.maxBufferedEvents)
            : appended;

        return [
          {
            size: next.length,
            dropped: next.length !== appended.length,
          } as const,
          next,
        ] as const;
      }),
    );

  const sendBatch = Effect.fn("AnalyticsService.sendBatch")(function* (
    events: ReadonlyArray<BufferedAnalyticsEvent>,
  ) {
    if (!(yield* telemetryEnabled) || !distinctId) return;

    if (hosted) {
      const binding = policy.analytics;
      if (!binding) return;
      const current = events.flatMap((event) => {
        if (event.plana !== binding.generation) return [];
        const { plana: _generation, ...captured } = event;
        return [captured];
      });
      if (current.length === 0) return;
      return yield* sink.send(binding.context, current).pipe(Effect.timeout(SEND_TIMEOUT));
    }

    const payload = {
      api_key: telemetryConfig.ingestKey,
      batch: events.map((event) => ({
        uuid: event.uuid,
        event: event.event,
        distinct_id: event.anonymous ? event.uuid : distinctId,
        properties: event.anonymous
          ? {
              ...event.properties,
              $process_person_profile: false,
              t3CodeVersion: packageJson.version,
              telemetryChannel: ServerConfig.telemetryChannel,
            }
          : {
              ...event.properties,
              ...(installId === null ? {} : { installId }),
              $process_person_profile: false,
              platform: hostPlatform,
              wsl: wslDistro,
              arch: hostArchitecture,
              t3CodeVersion: packageJson.version,
              telemetryChannel: ServerConfig.telemetryChannel,
              clientType,
              serverOs: serverOsFromNodePlatform(hostPlatform),
              serverArch: hostArchitecture,
              serverWslDistro: wslDistro,
              serverAppVersion: packageJson.version,
              serverMode: serverConfig.mode,
            },
        timestamp: event.capturedAt,
      })),
    };

    yield* HttpClientRequest.post(`${telemetryConfig.ingestHost}/batch/`).pipe(
      HttpClientRequest.bodyJson(payload),
      Effect.flatMap(httpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(SEND_TIMEOUT),
    );
  });

  // An anonymous event goes out alone, or the ingest could link it to the other events by request.
  const takeBatch = Ref.modify(bufferRef, (current) => {
    const next = current.findIndex((event) => event.anonymous);
    if (next === 0) return [current.slice(0, 1), current.slice(1)] as const;
    const linked = current.slice(0, next === -1 ? current.length : next);
    const batch = linked.slice(0, telemetryConfig.flushBatchSize);
    return [batch, current.slice(batch.length)] as const;
  });

  // Back off even after dropping rejected batches so bad API keys cannot drain the queue in a tight loop.
  const flush: AnalyticsService["Service"]["flush"] = Effect.gen(function* () {
    while (true) {
      const delivery = yield* Ref.get(deliveryRef);
      const batch = delivery.failedBatch.length > 0 ? delivery.failedBatch : yield* takeBatch;
      if (batch.length === 0) {
        return;
      }

      const sent = yield* Effect.result(sendBatch(batch));
      if (Result.isSuccess(sent)) {
        yield* Ref.set(deliveryRef, {
          failedBatch: [],
          batchAttempts: 0,
          firstFailedAt: 0,
          failures: 0,
          retryAt: 0,
        });
        continue;
      }

      const now = yield* Clock.currentTimeMillis;
      const failures = delivery.failures + 1;
      const batchAttempts = delivery.batchAttempts + 1;
      const firstFailedAt = delivery.batchAttempts === 0 ? now : delivery.firstFailedAt;
      const retryAt = now + retryDelayMs(failures, yield* Random.next);
      const error = sent.failure;
      const rejected =
        error._tag === "HttpClientError" &&
        error.reason._tag === "StatusCodeError" &&
        REJECTED_BATCH_STATUSES.has(error.reason.response.status);
      if (!rejected && now - firstFailedAt < MAX_BATCH_RETRY_MS) {
        yield* Ref.set(deliveryRef, {
          failedBatch: batch,
          batchAttempts,
          firstFailedAt,
          failures,
          retryAt,
        });
        yield* Effect.logDebug("Failed to send telemetry batch; will retry", {
          attempt: batchAttempts,
          cause: error,
        });
        return;
      }
      yield* Ref.set(deliveryRef, {
        failedBatch: [],
        batchAttempts: 0,
        firstFailedAt: 0,
        failures,
        retryAt,
      });
      yield* Effect.logWarning(
        rejected
          ? "Dropped telemetry batch the endpoint rejected"
          : "Dropped telemetry batch after repeated send failures",
        { events: batch.length, attempts: batchAttempts, cause: error },
      );
      return;
    }
  }).pipe(flushLock.withPermit);

  const flushWhenDue = Effect.gen(function* () {
    const { retryAt } = yield* Ref.get(deliveryRef);
    if ((yield* Clock.currentTimeMillis) >= retryAt) {
      yield* flush;
    }
  });

  const record: AnalyticsService["Service"]["record"] = Effect.fn("AnalyticsService.record")(
    function* (event, properties, options) {
      if (!(yield* telemetryEnabled) || !distinctId) return false;

      let pending: PendingEvent;
      if (hosted) {
        const binding = policy.analytics;
        if (!binding || options?.anonymous) return false;
        const started = options?.plana?.binding;
        if (started !== undefined && started !== binding.generation) return false;
        const projected = PlanaAnalytics.projectEvent(
          binding.context,
          event,
          properties,
          options?.plana,
          yield* usage.cachedRates,
        );
        if (!projected) return false;
        if (projected.event === "chat_message_sent") yield* usage.prepareRates;
        pending = { ...projected, plana: binding.generation };
      } else {
        if (event.startsWith("plana.")) return false;
        pending = {
          event,
          ...(properties ? { properties } : {}),
          ...(options?.anonymous ? { anonymous: true } : {}),
        };
      }

      // Catch Node UUID defects too; best-effort telemetry drops events without UUIDs.
      const uuid = yield* Effect.exit(crypto.uuidV7());
      if (Exit.isFailure(uuid)) return false;
      if (pending.plana && pending.plana !== policy.analytics?.generation) return false;

      const enqueueResult = yield* enqueueBufferedEvent(uuid.value, pending);
      if (enqueueResult.dropped) {
        yield* Effect.logDebug("analytics buffer full; dropping oldest event", {
          size: enqueueResult.size,
          event,
        });
      }
      return true;
    },
  );

  const recordOwners: AnalyticsService["Service"]["recordOwners"] = Effect.fn(
    "AnalyticsService.recordOwners",
  )((owners, observedBy) =>
    Effect.forEach(
      owners,
      ({ source, ownerId }) =>
        Ref.modify(recordedOwnersRef, (recorded) => {
          const key = `${source}:${ownerId}`;
          const seen = recorded[observedBy];
          return seen.has(key) || seen.size >= MAX_RECORDED_OWNERS
            ? [false, recorded]
            : [true, { ...recorded, [observedBy]: new Set(seen).add(key) }];
        }).pipe(
          Effect.flatMap((isNew) =>
            isNew
              ? record("install.owner_observed", { ownerSource: source, ownerId, observedBy })
              : Effect.void,
          ),
        ),
      { discard: true },
    ),
  );

  yield* Effect.forever(Effect.sleep(FLUSH_INTERVAL_MS).pipe(Effect.andThen(flushWhenDue)), {
    disableYield: true,
  }).pipe(Effect.forkScoped);

  yield* Effect.addFinalizer(() =>
    flush.pipe(Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT), Effect.ignore),
  );

  const feedbackBinding = Effect.gen(function* () {
    if (!hosted || !distinctId || !(yield* telemetryEnabled)) return null;
    return policy.analytics;
  });

  const feedbackScope = feedbackBinding.pipe(Effect.map((binding) => binding?.feedbackScope));
  const bindings = hosted ? policy.analyticsChanges : undefined;
  return AnalyticsService.of({
    feedbackScope,
    feedbackAvailability: bindings?.pipe(
      Stream.mapEffect(() => feedbackScope),
      Stream.changes,
    ),
    record,
    flush,
    recordOwners,
    submitFeedback: Effect.fn("AnalyticsService.submitFeedback")(
      function* (input) {
        const binding = yield* feedbackBinding;
        if (
          !binding ||
          (input.feedbackScope !== undefined && binding.feedbackScope !== input.feedbackScope)
        )
          return false;
        const uuid = input.submissionId ?? (yield* crypto.uuidV7());
        const capturedAt = DateTime.formatIso(yield* DateTime.now);
        const { category, message, page, version, answer } = input;
        const link =
          answer && (yield* AgentTraceContext).feedback?.(answer.threadId, answer.runId, message);
        yield* sink
          .send(binding.context, [
            {
              event: "plana_feedback_submitted",
              properties: {
                schema_version: 1,
                category,
                message,
                page,
                version,
                ...(input.answer
                  ? {
                      answer_id: hashTelemetryId(
                        binding.context.organizationId +
                          ":" +
                          input.answer.threadId +
                          ":" +
                          input.answer.itemId,
                      ),
                    }
                  : {}),
                ...(link ? { $ai_trace_id: link.traceId } : {}),
              },
              uuid,
              capturedAt,
            },
          ])
          .pipe(Effect.timeout(SEND_TIMEOUT));
        if (link) yield* link.submit;
        return true;
      },
      Effect.orElseSucceed(() => false),
    ),
    get planaBinding() {
      return hosted ? (policy.analytics?.generation ?? null) : null;
    },
    planaBindings: bindings?.pipe(Stream.filter((binding) => binding !== undefined)),
  });
});

export const layer = Layer.effect(AnalyticsService, make);
