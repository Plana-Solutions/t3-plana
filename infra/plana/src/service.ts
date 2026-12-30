import { orgPolicyProblem } from "@t3tools/client-runtime/org-policy";
import {
  ManagedPolicyDocument,
  type AuditLogEntry,
  type StoredOrgPolicy,
} from "@t3tools/contracts";
import { STARTING_ORG_POLICY } from "@t3tools/shared/planaStartingPolicy";
import * as Context from "effect/Context";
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
  readonly reportingId?: string;
}

export interface PolicyRead {
  readonly policy: StoredOrgPolicy | null;
  readonly runtime: PolicyRuntime | null;
}

export interface EffectiveOrgPolicy {
  readonly orgId: string;
  readonly version: number;
  readonly etag: string;
  readonly document: ManagedPolicyDocument;
  readonly runtime: PolicyRuntime | null;
}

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

const encoder = new TextEncoder();
const encodePolicyJson = Schema.encodeEffect(Schema.fromJsonString(ManagedPolicyDocument));
const decodePolicyStrict = Schema.decodeUnknownEffect(ManagedPolicyDocument, {
  onExcessProperty: "error",
});

export const computePolicyEtag = Effect.fn("PolicyControlPlane.computePolicyEtag")(function* (
  document: ManagedPolicyDocument,
) {
  const json = yield* encodePolicyJson(document).pipe(Effect.orDie);
  const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(json)));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `"${hex.slice(0, 24)}"`;
});

const validateOrgPolicyDocument = Effect.fn("PolicyControlPlane.validateOrgPolicyDocument")(
  function* (raw: unknown) {
    const document = yield* decodePolicyStrict(raw).pipe(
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
        etag: yield* computePolicyEtag(STARTING_ORG_POLICY),
        document: STARTING_ORG_POLICY,
      };
    }),
    putOrgPolicy: Effect.fn("PolicyControlPlane.putOrgPolicy")(function* (input) {
      const document = yield* validateOrgPolicyDocument(input.document);
      const [etag, startingEtag, timestamp] = yield* Effect.all([
        computePolicyEtag(document),
        computePolicyEtag(STARTING_ORG_POLICY),
        DateTime.now.pipe(Effect.map(DateTime.formatIso)),
      ]);
      // @effect-diagnostics cryptoRandomUUIDInEffect:off -- Uses WebCrypto randomUUID directly without SecureRandom wrapper.
      const auditId = crypto.randomUUID();
      const outcome = yield* storage.writePolicyAndAudit({
        orgId: input.orgId,
        expectedEtag: input.expectedEtag,
        startingEtag,
        etag,
        document,
        actor: input.actor,
        timestamp,
        auditId,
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

export const layer = Layer.effect(PolicyControlPlane, make);
