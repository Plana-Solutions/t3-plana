import * as Schema from "effect/Schema";

export const executorNextOrigin = "https://executor-next.planasolutions.ai";
export const projectId = "44700023-a45c-40a7-9f95-2ca69713cce2";
export const Stage = Schema.Literals(["dev", "staging", "prod"]);
export const OrgId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
const Id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,100}$/));
export const Storage = Schema.Struct({
  bucket: Schema.String.check(Schema.isPattern(/^[a-z0-9-]{3,63}$/)),
  account: Id,
  parent: Id,
  reader: Id,
  secret: Schema.String.check(Schema.isPattern(/^R2_[A-F0-9]{24}$/)),
});
export const Executor = Schema.Struct({
  group: Id,
  bot: Id,
  app: Id,
  slug: Id,
  source: Id,
  commit: Id,
  deployment: Id,
  connection: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
});
export const Runtime = Schema.Struct({
  orgId: OrgId,
  stage: Stage,
  version: Schema.Int,
  storage: Storage,
  executor: Executor,
  verifiedAt: Schema.Int,
});
export type Runtime = typeof Runtime.Type;
export const Step = Schema.Literals(["storage", "executor", "verify"]);
export const Block = Schema.Literals([
  "storage",
  "directory",
  "bot",
  "copy",
  "audience",
  "settings",
  "connection",
  "consent",
  "verification",
  "conflict",
]);
export type Block = typeof Block.Type;
export const Task = Schema.Struct({
  stage: Stage,
  orgId: OrgId,
  generation: Schema.Int,
  step: Step,
  lease: Id,
  storage: Schema.NullOr(Storage),
  executor: Schema.NullOr(Executor),
});
export type Task = typeof Task.Type;
export const Receipt = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("blocked"), reason: Block }),
  Schema.Struct({ kind: Schema.Literal("storage"), storage: Storage }),
  Schema.Struct({ kind: Schema.Literal("executor"), executor: Executor }),
  Schema.Struct({
    kind: Schema.Literal("verify"),
    checks: Schema.Struct({
      reader: Schema.Literal(true),
      parent: Schema.Literal(true),
      audience: Schema.Literal(true),
      scopedRead: Schema.Literal(true),
      managementDenied: Schema.Literal(true),
    }),
  }),
]);
export type Receipt = typeof Receipt.Type;
export const Progress = Schema.Struct({
  step: Schema.Literals(["starting", "storage", "executor", "verify", "ready"]),
  generation: Schema.Int,
  blocked: Schema.NullOr(Block),
  verifiedAt: Schema.NullOr(Schema.Number),
  storage: Schema.NullOr(Storage),
  executor: Schema.NullOr(Executor),
});
export type Progress = typeof Progress.Type;
