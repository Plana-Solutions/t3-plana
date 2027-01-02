import { decodePolicy, policyDigest } from "@t3tools/shared/managedPolicyDocument";
import { orgPolicyProblem } from "@t3tools/client-runtime/org-policy";
import {
  type ManagedPolicyDocument,
  type AuditLogEntry,
  type StoredOrgPolicy,
} from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class PolicyValidationError extends Schema.TaggedError<PolicyValidationError>()(
  "PolicyValidationError",
  { message: Schema.String },
) {}

export class PolicyStoreError extends Schema.TaggedError<PolicyStoreError>()("PolicyStoreError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class PolicyConflictError extends Schema.TaggedError<PolicyConflictError>()(
  "PolicyConflictError",
  { message: Schema.String },
) {}

export interface PolicyRuntime {
  readonly connection: string;
  readonly hasWorkspaceGrant: boolean;
}

export interface PolicyRead {
  readonly policy: StoredOrgPolicy | null;
  readonly runtime: PolicyRuntime | null;
}

type EffectiveOrgPolicy = Pick<StoredOrgPolicy, "orgId" | "version" | "etag" | "document"> &
  Pick<PolicyRead, "runtime">;

export interface WritePolicyAndAuditInput {
  readonly orgId: string;
  readonly expectedEtag: string | null | undefined;
  readonly startingEtag: string;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
  readonly actor: string;
  readonly timestamp: string;
  readonly auditId: string;
}

export type WritePolicyAndAuditOutcome =
  | { readonly _tag: "ok"; readonly policy: StoredOrgPolicy }
  | { readonly _tag: "conflict" };

export class PolicyStorage extends Context.Service<
  PolicyStorage,
  {
    readonly getPolicy: (
      orgId: string,
      scoped: boolean,
    ) => Effect.Effect<PolicyRead, PolicyStoreError>;
    readonly writePolicyAndAudit: (
      input: WritePolicyAndAuditInput,
    ) => Effect.Effect<WritePolicyAndAuditOutcome, PolicyStoreError>;
    readonly listAuditLog: (
      orgId: string,
      limit: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyStorage") {}

export class PolicyControlPlane extends Context.Service<
  PolicyControlPlane,
  {
    readonly getOrgPolicy: (
      orgId: string,
      scoped?: boolean,
    ) => Effect.Effect<EffectiveOrgPolicy, PolicyStoreError>;
    readonly putOrgPolicy: (input: {
      readonly orgId: string;
      readonly document: unknown;
      readonly actor: string;
      readonly expectedEtag?: string | null | undefined;
    }) => Effect.Effect<
      StoredOrgPolicy,
      PolicyValidationError | PolicyConflictError | PolicyStoreError
    >;
    readonly listAuditLog: (
      orgId: string,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<AuditLogEntry>, PolicyStoreError>;
  }
>()("t3code-plana-policy/service/PolicyControlPlane") {}

export const computePolicyEtag = Effect.fn("PolicyControlPlane.computePolicyEtag")(function* (
  document: ManagedPolicyDocument,
) {
  const hex = yield* policyDigest(document);
  return `"${hex.slice(0, 24)}"`;
}, Effect.provide(Digest.layerWebCrypto));

const validateOrgPolicyDocument = Effect.fn("PolicyControlPlane.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const document = yield* decodePolicy(raw).pipe(
      Effect.mapError(
        (e) =>
          new PolicyValidationError({
            message: `Invalid ManagedPolicyDocument: ${e.message.replace(/\s*\n\s*/g, " ")}`,
          }),
      ),
    );
    const problem = orgPolicyProblem(document);
    if (problem !== undefined) return yield* new PolicyValidationError({ message: problem });
    return document;
  },
);

const make = Effect.gen(function* () {
  const storage = yield* PolicyStorage;
  const random = yield* SecureRandom.SecureRandom;
  const startingEtag = yield* Effect.cached(computePolicyEtag(STARTING_ORG_POLICY));

  return PolicyControlPlane.of({
    getOrgPolicy: Effect.fn("PolicyControlPlane.getOrgPolicy")(function* (
      orgId: string,
      scoped = false,
    ) {
      const { policy: stored, runtime } = yield* storage.getPolicy(orgId, scoped);
      if (stored !== null) {
        return {
          runtime,
          orgId: stored.orgId,
          version: stored.version,
          etag: stored.etag,
          document: stored.document,
        };
      }
      return {
        runtime,
        orgId,
        version: 0,
        etag: yield* startingEtag,
        document: STARTING_ORG_POLICY,
      };
    }),
    putOrgPolicy: Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (input) {
      const document = yield* validateOrgPolicyDocument(input.document);
      const outcome = yield* storage.writePolicyAndAudit({
        orgId: input.orgId,
        expectedEtag: input.expectedEtag,
        startingEtag: yield* startingEtag,
        etag: yield* computePolicyEtag(document),
        document,
        actor: input.actor,
        timestamp: DateTime.formatIso(yield* DateTime.now),
        auditId: yield* random.uuidV4(),
      });
      if (outcome._tag === "conflict") {
        return yield* new PolicyConflictError({
          message: "Policy has changed since it was loaded; reload and retry.",
        });
      }
      return outcome.policy;
    }),
    listAuditLog: Effect.fn("PolicyControlPlane.listAuditLog")(function* (
      orgId: string,
      limit = 50,
    ) {
      return yield* storage.listAuditLog(orgId, Math.max(1, Math.min(200, Math.trunc(limit))));
    }),
  });
});

export const layer = Layer.effect(PolicyControlPlane, make).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);
