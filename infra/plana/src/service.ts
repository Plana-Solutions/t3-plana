import {
  ManagedPolicyDocument,
  type ClientSettingsPatch,
  type SecretReference,
} from "@t3tools/contracts";
import { and, desc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { PlanaCrypto, type SecretCryptoError } from "./crypto.ts";
import { PlanaDb } from "./db.ts";
import { configAuditLog, orgPolicies, scopedSecrets, userSettings } from "./persistence/schema.ts";
import {
  PolicyValidationError,
  resolveEffectiveUserConfig,
  validateOrgPolicyDocument,
  validateUserClientSettingsPatch,
  type EffectiveUserConfig,
} from "./policyResolution.ts";

export class PolicyStoreError extends Schema.TaggedError<PolicyStoreError>()("PolicyStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Database error during ${this.operation}.`;
  }
}

export class PolicyConflictError extends Schema.TaggedError<PolicyConflictError>()(
  "PolicyConflictError",
  {
    orgId: Schema.String,
  },
) {
  override get message(): string {
    return "Policy has changed since it was loaded; reload and retry.";
  }
}

export interface StoredOrgPolicy {
  readonly orgId: string;
  readonly version: number;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface SecretMetadata {
  readonly id: string;
  readonly orgId: string;
  readonly userId: string | null;
  readonly name: string;
  readonly kind: "encrypted" | "reference";
  readonly providerRef: SecretReference | null;
  readonly keyVersion: number;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface AuditLogEntry {
  readonly id: string;
  readonly orgId: string;
  readonly userId: string | null;
  readonly scope: "org_policy" | "user_settings" | "org_secret" | "user_secret";
  readonly action: string;
  readonly key: string;
  readonly actor: string;
  readonly summary: string;
  readonly createdAt: string;
}

export type PutSecretInput =
  | {
      readonly orgId: string;
      readonly userId?: string | null;
      readonly name: string;
      readonly kind: "encrypted";
      readonly value: Redacted.Redacted<string>;
      readonly actor: string;
    }
  | {
      readonly orgId: string;
      readonly userId?: string | null;
      readonly name: string;
      readonly kind: "reference";
      readonly providerRef: SecretReference;
      readonly actor: string;
    };

export class PolicyRepository extends Context.Service<
  PolicyRepository,
  {
    readonly ping: () => Effect.Effect<void, PolicyStoreError>;
    readonly getOrgPolicy: (
      orgId: string,
    ) => Effect.Effect<StoredOrgPolicy | null, PolicyStoreError>;
    readonly saveOrgPolicy: (input: {
      readonly orgId: string;
      readonly etag: string;
      readonly document: ManagedPolicyDocument;
      readonly actor: string;
      readonly expectedEtag?: string | null | undefined;
      readonly timestamp: string;
      readonly auditId: string;
      readonly formatAuditSummary: (version: number) => string;
    }) => Effect.Effect<StoredOrgPolicy, PolicyConflictError | PolicyStoreError>;
    readonly getUserSettings: (
      orgId: string,
      userId: string,
    ) => Effect.Effect<ClientSettingsPatch | null, PolicyStoreError>;
    readonly saveUserSettings: (input: {
      readonly orgId: string;
      readonly userId: string;
      readonly settings: ClientSettingsPatch;
      readonly actor: string;
      readonly timestamp: string;
      readonly auditId: string;
      readonly auditKey: string;
      readonly auditSummary: string;
    }) => Effect.Effect<void, PolicyStoreError>;
    readonly listSecrets: (
      orgId: string,
      scopeUser: string,
    ) => Effect.Effect<ReadonlyArray<SecretMetadata>, PolicyStoreError>;
    readonly saveSecret: (input: {
      readonly id: string;
      readonly orgId: string;
      readonly scopeUser: string;
      readonly name: string;
      readonly kind: "encrypted" | "reference";
      readonly ciphertext: string | null;
      readonly iv: string | null;
      readonly keyVersion: number;
      readonly providerRef: SecretReference | null;
      readonly actor: string;
      readonly timestamp: string;
      readonly auditId: string;
      readonly auditScope: "org_secret" | "user_secret";
      readonly auditSummary: string;
    }) => Effect.Effect<SecretMetadata, PolicyStoreError>;
    readonly deleteSecret: (input: {
      readonly orgId: string;
      readonly scopeUser: string;
      readonly name: string;
      readonly actor: string;
      readonly timestamp: string;
      readonly auditId: string;
      readonly auditScope: "org_secret" | "user_secret";
      readonly auditSummary: string;
    }) => Effect.Effect<boolean, PolicyStoreError>;
    readonly listAuditLog: (
      orgId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyRepository") {}

export class PolicyControlPlane extends Context.Service<
  PolicyControlPlane,
  {
    readonly healthCheck: () => Effect.Effect<void, PolicyStoreError>;
    readonly getOrgPolicy: (
      orgId: string,
    ) => Effect.Effect<StoredOrgPolicy | null, PolicyStoreError>;
    readonly putOrgPolicy: (input: {
      readonly orgId: string;
      readonly document: unknown;
      readonly actor: string;
      /** Optional optimistic concurrency precondition: string ETag to match, or null to require absent. */
      readonly expectedEtag?: string | null | undefined;
    }) => Effect.Effect<
      StoredOrgPolicy,
      PolicyValidationError | PolicyConflictError | SecretCryptoError | PolicyStoreError
    >;
    readonly getUserSettings: (
      orgId: string,
      userId: string,
    ) => Effect.Effect<ClientSettingsPatch | null, PolicyStoreError>;
    readonly putUserSettings: (input: {
      readonly orgId: string;
      readonly userId: string;
      readonly settings: unknown;
      readonly actor: string;
    }) => Effect.Effect<ClientSettingsPatch, PolicyValidationError | PolicyStoreError>;
    readonly getEffectiveConfig: (
      orgId: string,
      userId: string,
    ) => Effect.Effect<EffectiveUserConfig, PolicyStoreError>;
    readonly listSecrets: (
      orgId: string,
      userId?: string | null,
    ) => Effect.Effect<ReadonlyArray<SecretMetadata>, PolicyStoreError>;
    readonly putSecret: (
      input: PutSecretInput,
    ) => Effect.Effect<
      SecretMetadata,
      PolicyValidationError | SecretCryptoError | PolicyStoreError
    >;
    readonly deleteSecret: (input: {
      readonly orgId: string;
      readonly userId?: string | null;
      readonly name: string;
      readonly actor: string;
    }) => Effect.Effect<boolean, PolicyStoreError>;
    readonly listAuditLog: (
      orgId: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyControlPlane") {}

const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));
const isPolicyConflictError = Schema.is(PolicyConflictError);
const isPolicyStoreError = Schema.is(PolicyStoreError);

const secretAad = (orgId: string, userId: string, name: string) =>
  JSON.stringify(["plana:secret:v1", orgId, userId, name]);

const normalizeUserId = (userId: string | null | undefined): string => userId?.trim() ?? "";

const validateSecretName = (name: string) =>
  /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/.test(name)
    ? Effect.succeed(name)
    : Effect.fail(
        new PolicyValidationError({
          target: "secret-name",
          key: name,
        }),
      );

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const toSecretMetadata = (row: typeof scopedSecrets.$inferSelect): SecretMetadata => ({
  id: row.id,
  orgId: row.orgId,
  userId: row.userId === "" ? null : row.userId,
  name: row.name,
  kind: row.kind,
  providerRef: row.providerRefJson ?? null,
  keyVersion: row.keyVersion,
  updatedBy: row.updatedBy,
  updatedAt: row.updatedAt,
});

const make = Effect.gen(function* () {
  const repo = yield* PolicyRepository;
  const crypto = yield* PlanaCrypto;
  const random = yield* SecureRandom.SecureRandom;

  const newId = random.uuidV4().pipe(Effect.orDie);

  const healthCheck = Effect.fn("PolicyControlPlane.healthCheck")(function* () {
    yield* repo.ping();
  });

  const getOrgPolicy = Effect.fn("PolicyControlPlane.getOrgPolicy")(function* (orgId: string) {
    return yield* repo.getOrgPolicy(orgId);
  });

  const putOrgPolicy = Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (input: {
    readonly orgId: string;
    readonly document: unknown;
    readonly actor: string;
    readonly expectedEtag?: string | null | undefined;
  }) {
    const document = yield* validateOrgPolicyDocument(input.document);
    const serialized = yield* encodePolicyJson(document).pipe(
      Effect.mapError((cause) => new PolicyStoreError({ operation: "putOrgPolicy.encode", cause })),
    );
    const etag = yield* crypto.computePolicyEtag(serialized);
    const timestamp = yield* nowIso;
    const auditId = yield* newId;
    return yield* repo.saveOrgPolicy({
      orgId: input.orgId,
      etag,
      document,
      actor: input.actor,
      expectedEtag: input.expectedEtag,
      timestamp,
      auditId,
      formatAuditSummary: (version) =>
        `Updated org policy to v${version} (${document.organization}).`,
    });
  });

  const getUserSettings = Effect.fn("PolicyControlPlane.getUserSettings")(function* (
    orgId: string,
    userId: string,
  ) {
    return yield* repo.getUserSettings(orgId, userId);
  });

  const putUserSettings = Effect.fn("PolicyControlPlane.putUserSettings")(function* (input: {
    readonly orgId: string;
    readonly userId: string;
    readonly settings: unknown;
    readonly actor: string;
  }) {
    const validated = yield* validateUserClientSettingsPatch(input.settings);
    const timestamp = yield* nowIso;
    const auditId = yield* newId;
    const keys = Object.keys(validated);
    yield* repo.saveUserSettings({
      orgId: input.orgId,
      userId: input.userId,
      settings: validated,
      actor: input.actor,
      timestamp,
      auditId,
      auditKey: keys.join(",") || "settings",
      auditSummary: `Updated ${keys.length} synced client setting(s).`,
    });
    return validated;
  });

  const getEffectiveConfig = Effect.fn("PolicyControlPlane.getEffectiveConfig")(function* (
    orgId: string,
    userId: string,
  ) {
    const [orgPolicy, user] = yield* Effect.all([
      repo.getOrgPolicy(orgId),
      repo.getUserSettings(orgId, userId),
    ]);
    return resolveEffectiveUserConfig({
      orgId,
      userId,
      orgPolicy: orgPolicy?.document ?? null,
      policyVersion: orgPolicy?.version ?? null,
      userSettings: user,
    });
  });

  const listSecrets = Effect.fn("PolicyControlPlane.listSecrets")(function* (
    orgId: string,
    userId?: string | null,
  ) {
    return yield* repo.listSecrets(orgId, normalizeUserId(userId));
  });

  const putSecret = Effect.fn("PolicyControlPlane.putSecret")(function* (input: PutSecretInput) {
    const name = yield* validateSecretName(input.name);
    const scopeUser = normalizeUserId(input.userId);
    const timestamp = yield* nowIso;
    const id = yield* newId;
    const encrypted =
      input.kind === "encrypted"
        ? yield* crypto.encryptSecret({
            plaintext: input.value,
            aad: secretAad(input.orgId, scopeUser, name),
          })
        : null;
    const providerRef = input.kind === "reference" ? input.providerRef : null;
    const auditId = yield* newId;
    const auditScope = scopeUser === "" ? "org_secret" : "user_secret";
    const auditSummary =
      input.kind === "encrypted"
        ? `Rotated encrypted secret "${name}" (key v${crypto.keyVersion}).`
        : `Linked secret "${name}" to provider "${input.providerRef.provider}".`;

    return yield* repo.saveSecret({
      id,
      orgId: input.orgId,
      scopeUser,
      name,
      kind: input.kind,
      ciphertext: encrypted?.ciphertext ?? null,
      iv: encrypted?.iv ?? null,
      keyVersion: crypto.keyVersion,
      providerRef,
      actor: input.actor,
      timestamp,
      auditId,
      auditScope,
      auditSummary,
    });
  });

  const deleteSecret = Effect.fn("PolicyControlPlane.deleteSecret")(function* (input: {
    readonly orgId: string;
    readonly userId?: string | null;
    readonly name: string;
    readonly actor: string;
  }) {
    const scopeUser = normalizeUserId(input.userId);
    const timestamp = yield* nowIso;
    const auditId = yield* newId;
    return yield* repo.deleteSecret({
      orgId: input.orgId,
      scopeUser,
      name: input.name,
      actor: input.actor,
      timestamp,
      auditId,
      auditScope: scopeUser === "" ? "org_secret" : "user_secret",
      auditSummary: `Removed secret "${input.name}".`,
    });
  });

  const listAuditLog = Effect.fn("PolicyControlPlane.listAuditLog")(function* (
    orgId: string,
    limit = 50,
  ) {
    const clamped = Math.max(1, Math.min(200, limit));
    return yield* repo.listAuditLog(orgId, clamped);
  });

  return PolicyControlPlane.of({
    healthCheck,
    getOrgPolicy,
    putOrgPolicy,
    getUserSettings,
    putUserSettings,
    getEffectiveConfig,
    listSecrets,
    putSecret,
    deleteSecret,
    listAuditLog,
  });
});

export const layer = Layer.effect(PolicyControlPlane, make);

const queryErr = (operation: string) => (cause: unknown) =>
  new PolicyStoreError({ operation, cause });

/** Postgres + Drizzle repository backed by `PlanaDb` (Hyperdrive in production, PGlite in tests). */
export const layerPostgresRepository = Layer.effect(
  PolicyRepository,
  Effect.gen(function* () {
    const db = yield* PlanaDb;

    return PolicyRepository.of({
      ping: Effect.fn("PolicyRepository.postgres.ping")(function* () {
        yield* db.execute(sql`SELECT 1`).pipe(Effect.mapError(queryErr("ping")));
      }),

      getOrgPolicy: Effect.fn("PolicyRepository.postgres.getOrgPolicy")(function* (orgId: string) {
        const rows = yield* db
          .select()
          .from(orgPolicies)
          .where(eq(orgPolicies.orgId, orgId))
          .limit(1)
          .pipe(Effect.mapError(queryErr("getOrgPolicy")));
        const row = rows[0];
        if (row === undefined) return null;
        return {
          orgId: row.orgId,
          version: row.version,
          etag: row.etag,
          document: row.documentJson,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        } satisfies StoredOrgPolicy;
      }),

      saveOrgPolicy: Effect.fn("PolicyRepository.postgres.saveOrgPolicy")(function* (input) {
        const row = yield* db
          .transaction(
            Effect.fn("PolicyRepository.postgres.saveOrgPolicy.tx")(function* (tx) {
              let persisted: typeof orgPolicies.$inferSelect | undefined;
              if (input.expectedEtag === null) {
                const returned = yield* tx
                  .insert(orgPolicies)
                  .values({
                    orgId: input.orgId,
                    version: 1,
                    etag: input.etag,
                    documentJson: input.document,
                    updatedBy: input.actor,
                    createdAt: input.timestamp,
                    updatedAt: input.timestamp,
                  })
                  .onConflictDoNothing({ target: orgPolicies.orgId })
                  .returning()
                  .pipe(Effect.mapError(queryErr("putOrgPolicy.create")));
                persisted = returned[0];
              } else if (typeof input.expectedEtag === "string") {
                const returned = yield* tx
                  .update(orgPolicies)
                  .set({
                    version: sql`${orgPolicies.version} + 1`,
                    etag: input.etag,
                    documentJson: input.document,
                    updatedBy: input.actor,
                    updatedAt: input.timestamp,
                  })
                  .where(
                    and(
                      eq(orgPolicies.orgId, input.orgId),
                      eq(orgPolicies.etag, input.expectedEtag),
                    ),
                  )
                  .returning()
                  .pipe(Effect.mapError(queryErr("putOrgPolicy.update")));
                persisted = returned[0];
              } else {
                const returned = yield* tx
                  .insert(orgPolicies)
                  .values({
                    orgId: input.orgId,
                    version: 1,
                    etag: input.etag,
                    documentJson: input.document,
                    updatedBy: input.actor,
                    createdAt: input.timestamp,
                    updatedAt: input.timestamp,
                  })
                  .onConflictDoUpdate({
                    target: orgPolicies.orgId,
                    set: {
                      version: sql`${orgPolicies.version} + 1`,
                      etag: input.etag,
                      documentJson: input.document,
                      updatedBy: input.actor,
                      updatedAt: input.timestamp,
                    },
                  })
                  .returning()
                  .pipe(Effect.mapError(queryErr("putOrgPolicy.upsert")));
                persisted = returned[0];
              }
              if (persisted === undefined) {
                return yield* new PolicyConflictError({ orgId: input.orgId });
              }
              yield* tx
                .insert(configAuditLog)
                .values({
                  id: input.auditId,
                  orgId: input.orgId,
                  userId: null,
                  scope: "org_policy",
                  action: persisted.version === 1 ? "create" : "update",
                  key: "policy",
                  actor: input.actor,
                  summary: input.formatAuditSummary(persisted.version),
                  createdAt: input.timestamp,
                })
                .pipe(Effect.mapError(queryErr("putOrgPolicy.audit")));
              return persisted;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              isPolicyConflictError(error) || isPolicyStoreError(error)
                ? error
                : queryErr("putOrgPolicy")(error),
            ),
          );

        return {
          orgId: row.orgId,
          version: row.version,
          etag: row.etag,
          document: row.documentJson,
          updatedBy: row.updatedBy,
          updatedAt: row.updatedAt,
        } satisfies StoredOrgPolicy;
      }),

      getUserSettings: Effect.fn("PolicyRepository.postgres.getUserSettings")(function* (
        orgId: string,
        userId: string,
      ) {
        const rows = yield* db
          .select()
          .from(userSettings)
          .where(and(eq(userSettings.orgId, orgId), eq(userSettings.userId, userId)))
          .limit(1)
          .pipe(Effect.mapError(queryErr("getUserSettings")));
        return rows[0]?.settingsJson ?? null;
      }),

      saveUserSettings: Effect.fn("PolicyRepository.postgres.saveUserSettings")(function* (input) {
        yield* db
          .transaction(
            Effect.fn("PolicyRepository.postgres.saveUserSettings.tx")(function* (tx) {
              yield* tx
                .insert(userSettings)
                .values({
                  orgId: input.orgId,
                  userId: input.userId,
                  settingsJson: input.settings,
                  updatedBy: input.actor,
                  updatedAt: input.timestamp,
                })
                .onConflictDoUpdate({
                  target: [userSettings.orgId, userSettings.userId],
                  set: {
                    settingsJson: input.settings,
                    updatedBy: input.actor,
                    updatedAt: input.timestamp,
                  },
                })
                .pipe(Effect.mapError(queryErr("putUserSettings")));
              yield* tx
                .insert(configAuditLog)
                .values({
                  id: input.auditId,
                  orgId: input.orgId,
                  userId: input.userId,
                  scope: "user_settings",
                  action: "update",
                  key: input.auditKey,
                  actor: input.actor,
                  summary: input.auditSummary,
                  createdAt: input.timestamp,
                })
                .pipe(Effect.mapError(queryErr("putUserSettings.audit")));
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              isPolicyStoreError(error) ? error : queryErr("putUserSettings")(error),
            ),
          );
      }),

      listSecrets: Effect.fn("PolicyRepository.postgres.listSecrets")(function* (
        orgId: string,
        scopeUser: string,
      ) {
        const rows = yield* db
          .select()
          .from(scopedSecrets)
          .where(and(eq(scopedSecrets.orgId, orgId), eq(scopedSecrets.userId, scopeUser)))
          .pipe(Effect.mapError(queryErr("listSecrets")));
        return rows.map(toSecretMetadata);
      }),

      saveSecret: Effect.fn("PolicyRepository.postgres.saveSecret")(function* (input) {
        const persisted = yield* db
          .transaction(
            Effect.fn("PolicyRepository.postgres.saveSecret.tx")(function* (tx) {
              const returned = yield* tx
                .insert(scopedSecrets)
                .values({
                  id: input.id,
                  orgId: input.orgId,
                  userId: input.scopeUser,
                  name: input.name,
                  kind: input.kind,
                  ciphertext: input.ciphertext,
                  iv: input.iv,
                  keyVersion: input.keyVersion,
                  providerRefJson: input.providerRef,
                  updatedBy: input.actor,
                  createdAt: input.timestamp,
                  updatedAt: input.timestamp,
                })
                .onConflictDoUpdate({
                  target: [scopedSecrets.orgId, scopedSecrets.userId, scopedSecrets.name],
                  set: {
                    kind: input.kind,
                    ciphertext: input.ciphertext,
                    iv: input.iv,
                    keyVersion: input.keyVersion,
                    providerRefJson: input.providerRef,
                    updatedBy: input.actor,
                    updatedAt: input.timestamp,
                  },
                })
                .returning()
                .pipe(Effect.mapError(queryErr("putSecret.upsert")));
              yield* tx
                .insert(configAuditLog)
                .values({
                  id: input.auditId,
                  orgId: input.orgId,
                  userId: input.scopeUser === "" ? null : input.scopeUser,
                  scope: input.auditScope,
                  action: "rotate",
                  key: input.name,
                  actor: input.actor,
                  summary: input.auditSummary,
                  createdAt: input.timestamp,
                })
                .pipe(Effect.mapError(queryErr("putSecret.audit")));
              return returned[0]!;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              isPolicyStoreError(error) ? error : queryErr("putSecret")(error),
            ),
          );

        return toSecretMetadata(persisted);
      }),

      deleteSecret: Effect.fn("PolicyRepository.postgres.deleteSecret")(function* (input) {
        return yield* db
          .transaction(
            Effect.fn("PolicyRepository.postgres.deleteSecret.tx")(function* (tx) {
              const deleted = yield* tx
                .delete(scopedSecrets)
                .where(
                  and(
                    eq(scopedSecrets.orgId, input.orgId),
                    eq(scopedSecrets.userId, input.scopeUser),
                    eq(scopedSecrets.name, input.name),
                  ),
                )
                .returning({ id: scopedSecrets.id })
                .pipe(Effect.mapError(queryErr("deleteSecret")));
              if (deleted.length === 0) return false;
              yield* tx
                .insert(configAuditLog)
                .values({
                  id: input.auditId,
                  orgId: input.orgId,
                  userId: input.scopeUser === "" ? null : input.scopeUser,
                  scope: input.auditScope,
                  action: "delete",
                  key: input.name,
                  actor: input.actor,
                  summary: input.auditSummary,
                  createdAt: input.timestamp,
                })
                .pipe(Effect.mapError(queryErr("deleteSecret.audit")));
              return true;
            }),
          )
          .pipe(
            Effect.mapError((error) =>
              isPolicyStoreError(error) ? error : queryErr("deleteSecret")(error),
            ),
          );
      }),

      listAuditLog: Effect.fn("PolicyRepository.postgres.listAuditLog")(function* (
        orgId: string,
        limit: number,
      ) {
        return yield* db
          .select()
          .from(configAuditLog)
          .where(eq(configAuditLog.orgId, orgId))
          .orderBy(desc(configAuditLog.createdAt))
          .limit(limit)
          .pipe(Effect.mapError(queryErr("listAuditLog")));
      }),
    });
  }),
);

/** In-memory repository for deterministic unit tests and local standalone previewing. */
export const layerMemoryRepository = Layer.sync(PolicyRepository, () => {
  const policies = new Map<string, StoredOrgPolicy>();
  const users = new Map<string, ClientSettingsPatch>();
  const secrets = new Map<
    string,
    SecretMetadata & { readonly ciphertext?: string; readonly iv?: string }
  >();
  const audit: Array<AuditLogEntry> = [];

  const userKey = (orgId: string, userId: string) => `${orgId}::${userId}`;
  const secretKey = (orgId: string, userId: string, name: string) => `${orgId}::${userId}::${name}`;

  return PolicyRepository.of({
    ping: Effect.fn("PolicyRepository.memory.ping")(function* () {}),

    getOrgPolicy: Effect.fn("PolicyRepository.memory.getOrgPolicy")((orgId: string) =>
      Effect.sync(() => policies.get(orgId) ?? null),
    ),

    saveOrgPolicy: Effect.fn("PolicyRepository.memory.saveOrgPolicy")(function* (input) {
      const previous = policies.get(input.orgId);
      if (input.expectedEtag !== undefined) {
        const currentEtag = previous?.etag ?? null;
        if (currentEtag !== input.expectedEtag) {
          return yield* new PolicyConflictError({ orgId: input.orgId });
        }
      }
      const stored: StoredOrgPolicy = {
        orgId: input.orgId,
        version: (previous?.version ?? 0) + 1,
        etag: input.etag,
        document: input.document,
        updatedBy: input.actor,
        updatedAt: input.timestamp,
      };
      policies.set(input.orgId, stored);
      audit.unshift({
        id: input.auditId,
        orgId: input.orgId,
        userId: null,
        scope: "org_policy",
        action: previous ? "update" : "create",
        key: "policy",
        actor: input.actor,
        summary: input.formatAuditSummary(stored.version),
        createdAt: input.timestamp,
      });
      return stored;
    }),

    getUserSettings: Effect.fn("PolicyRepository.memory.getUserSettings")(
      (orgId: string, userId: string) =>
        Effect.sync(() => users.get(userKey(orgId, userId)) ?? null),
    ),

    saveUserSettings: Effect.fn("PolicyRepository.memory.saveUserSettings")((input) =>
      Effect.sync(() => {
        users.set(userKey(input.orgId, input.userId), input.settings);
        audit.unshift({
          id: input.auditId,
          orgId: input.orgId,
          userId: input.userId,
          scope: "user_settings",
          action: "update",
          key: input.auditKey,
          actor: input.actor,
          summary: input.auditSummary,
          createdAt: input.timestamp,
        });
      }),
    ),

    listSecrets: Effect.fn("PolicyRepository.memory.listSecrets")(
      (orgId: string, scopeUser: string) =>
        Effect.sync(() =>
          [...secrets.values()]
            .filter((entry) => entry.orgId === orgId && (entry.userId ?? "") === scopeUser)
            .map(({ ciphertext: _c, iv: _iv, ...meta }) => meta),
        ),
    ),

    saveSecret: Effect.fn("PolicyRepository.memory.saveSecret")((input) =>
      Effect.sync(() => {
        const key = secretKey(input.orgId, input.scopeUser, input.name);
        const previous = secrets.get(key);
        const meta: SecretMetadata = {
          id: previous?.id ?? input.id,
          orgId: input.orgId,
          userId: input.scopeUser === "" ? null : input.scopeUser,
          name: input.name,
          kind: input.kind,
          providerRef: input.providerRef,
          keyVersion: input.keyVersion,
          updatedBy: input.actor,
          updatedAt: input.timestamp,
        };
        secrets.set(key, {
          ...meta,
          ...(input.ciphertext !== null && input.iv !== null
            ? { ciphertext: input.ciphertext, iv: input.iv }
            : {}),
        });
        audit.unshift({
          id: input.auditId,
          orgId: input.orgId,
          userId: input.scopeUser === "" ? null : input.scopeUser,
          scope: input.auditScope,
          action: "rotate",
          key: input.name,
          actor: input.actor,
          summary: input.auditSummary,
          createdAt: input.timestamp,
        });
        return meta;
      }),
    ),

    deleteSecret: Effect.fn("PolicyRepository.memory.deleteSecret")((input) =>
      Effect.sync(() => {
        const removed = secrets.delete(secretKey(input.orgId, input.scopeUser, input.name));
        if (removed) {
          audit.unshift({
            id: input.auditId,
            orgId: input.orgId,
            userId: input.scopeUser === "" ? null : input.scopeUser,
            scope: input.auditScope,
            action: "delete",
            key: input.name,
            actor: input.actor,
            summary: input.auditSummary,
            createdAt: input.timestamp,
          });
        }
        return removed;
      }),
    ),

    listAuditLog: Effect.fn("PolicyRepository.memory.listAuditLog")(
      (orgId: string, limit: number) =>
        Effect.sync(() => audit.filter((entry) => entry.orgId === orgId).slice(0, limit)),
    ),
  });
});
