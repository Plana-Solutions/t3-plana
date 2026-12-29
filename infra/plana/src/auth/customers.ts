import { tokensEqualPromise } from "../sandboxBackup.ts";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  OutcomeProfile,
  MunicipalityCode,
  BaseApp,
  type ProvisioningSelection,
  Progress,
  ReportKey,
  Stage,
  reportingIdFor,
} from "../provisioning/model.ts";
import {
  inviteMember,
  isActivated,
  isInviteError,
  type InviteContext,
  type InviteDeps,
} from "./invite.ts";
import { primaryRole } from "@t3tools/shared/planaRoles";

const email = Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/));
const CustomerRequest = Schema.Struct({
  stage: Stage,
  action: Schema.optional(
    Schema.Literals(["start", "start-municipality", "resume", "verify", "consent", "status"]),
  ),
  municipalityCode: Schema.optionalKey(MunicipalityCode),
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  name: Schema.String.check(Schema.isNonEmpty()),
  organizationId: Schema.optional(Schema.NonEmptyString),
  consentCallback: Schema.optional(Schema.NonEmptyString),
  apply: Schema.Boolean,
  reportKey: Schema.optionalKey(ReportKey),
  outcomeProfile: Schema.optionalKey(OutcomeProfile),
  invitation: Schema.optional(
    Schema.Struct({
      action: Schema.Literals(["invite", "resend"]),
      adminEmail: email,
      inviterEmail: email,
    }),
  ),
});

export type CustomerInput = typeof CustomerRequest.Type;

export const CustomerResult = Schema.Struct({
  organizationId: Schema.NullOr(Schema.String),
  baseApp: Schema.optionalKey(BaseApp),
  created: Schema.Boolean,
  invited: Schema.Boolean,
  owner: Schema.Literals(["absent", "pending", "active"]),
  progress: Schema.optional(Schema.NullOr(Progress)),
  files: Schema.Boolean,
  executor: Schema.Boolean,
  email: Schema.Boolean,
});

export interface SetupConfig {
  readonly stage: string;
  readonly email: boolean;
  readonly municipalityEnabled?: boolean;
  readonly provisioning: (
    orgId: string,
    action: Exclude<NonNullable<CustomerInput["action"]>, "start-municipality">,
    consentCallback?: string,
    selection?: ProvisioningSelection,
  ) => Promise<Progress | null>;
  readonly files: (orgId: string) => boolean;
  readonly executor: (orgId: string) => boolean;
}

const provisionCustomer = async (
  context: InviteContext,
  deps: InviteDeps & { setup: SetupConfig },
  input: CustomerInput,
): Promise<typeof CustomerResult.Type> => {
  const { setup } = deps;
  if (input.stage !== setup.stage) throw new APIError("CONFLICT", { message: "Stage mismatch" });
  let org = await context.adapter.findOne<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "slug", value: input.slug }],
  });
  const invite = input.invitation;
  // A distinct action prevents older Workers from silently provisioning Property Base.
  const municipal = input.action === "start-municipality";
  const requested = municipal ? "start" : input.action;
  if (municipal && input.outcomeProfile === "property") {
    throw new APIError("CONFLICT", { message: "Municipality Base requires standard outcomes" });
  }
  if (municipal !== (input.municipalityCode !== undefined)) {
    throw new APIError("CONFLICT", {
      message: "Supply a four-digit municipality code only for Municipality Base",
    });
  }
  if (
    (org && org.name !== input.name) ||
    (input.organizationId && input.organizationId !== org?.id) ||
    (invite && !input.organizationId)
  ) {
    throw new APIError("CONFLICT", { message: "Check organization ID, slug and name" });
  }
  if (
    ((input.reportKey || input.outcomeProfile) && requested !== "start") ||
    (invite && input.action) ||
    (input.action && requested !== "start" && !input.organizationId) ||
    (input.consentCallback !== undefined && input.action !== "consent") ||
    (input.action === "consent" && input.apply && !input.consentCallback)
  ) {
    throw new APIError("CONFLICT", {
      message: "Pin the organization and perform one action at a time",
    });
  }
  const current = requested === "start" && org ? await setup.provisioning(org.id, "status") : null;
  if (requested === "start") {
    const code =
      current?.template?.kind === "municipality" ? current.template.municipalityCode : undefined;
    if (current && code !== input.municipalityCode)
      throw new APIError("CONFLICT", {
        message: "Base app and municipality code are fixed at first setup",
      });
    if (!current && municipal && !setup.municipalityEnabled)
      throw new APIError("CONFLICT", {
        message: "Municipality Base is not configured for this stage",
      });
  }
  const created = !org && input.apply && (!requested || requested === "start");
  if (created) {
    org = await context.adapter.create<Record<string, unknown>, { id: string; name: string }>({
      model: "organization",
      data: {
        name: input.name,
        slug: input.slug,
        createdAt: DateTime.toDate(DateTime.nowUnsafe()),
      },
    });
  }
  const organizationId = org?.id ?? null;
  const member = organizationId
    ? (
        await context.adapter.findMany<{ userId: string; role: string }>({
          model: "member",
          where: [
            { field: "organizationId", value: organizationId },
            { field: "role", value: "owner", operator: "contains" },
          ],
        })
      ).find((row) => primaryRole(row.role) === "owner")
    : undefined;
  const user =
    member &&
    (await context.adapter.findOne<{ email: string }>({
      model: "user",
      where: [{ field: "id", value: member.userId }],
    }));
  if (member && !user) throw new APIError("CONFLICT", { message: "Owner missing user" });
  const address = invite?.adminEmail.toLowerCase();
  if (address && user && user.email.toLowerCase() !== address) {
    throw new APIError("CONFLICT", { message: "Another owner already exists" });
  }
  const target = user ? user.email : address;
  const account =
    target && (await context.internalAdapter.findUserByEmail(target, { includeAccounts: true }));
  const active = !!account && isActivated(account);
  const action = input.apply && requested ? requested : "status";
  if (action === "start" && organizationId && !created && !current) {
    if (
      !input.organizationId ||
      setup.files(organizationId) ||
      setup.executor(organizationId) ||
      (await context.adapter.findOne({
        model: "member",
        where: [{ field: "organizationId", value: organizationId }],
      }))
    ) {
      throw new APIError("CONFLICT", {
        message: "Existing organization requires an explicit ID and an empty configuration",
      });
    }
  }
  const selection = {
    ...(input.municipalityCode && { municipalityCode: input.municipalityCode }),
    ...(input.reportKey && {
      reportingId: reportingIdFor(input.stage, input.slug, input.reportKey),
    }),
    ...(input.outcomeProfile && { outcomeProfile: input.outcomeProfile }),
  };
  const progress = organizationId
    ? await setup.provisioning(organizationId, action, input.consentCallback, selection)
    : null;
  if (action !== "status" && !progress)
    throw new APIError("CONFLICT", {
      message: "Provisioning unavailable. Check status and stage configuration.",
    });
  const result: typeof CustomerResult.Type = {
    progress,
    ...(progress || requested === "start"
      ? { baseApp: progress?.template?.kind ?? (municipal ? "municipality" : "property") }
      : {}),
    organizationId,
    created,
    invited: false,
    owner: member ? (active ? "active" : "pending") : "absent",
    files: !!progress?.storage || (!!organizationId && setup.files(organizationId)),
    executor: !!progress?.executor || (!!organizationId && setup.executor(organizationId)),
    email: setup.email,
  };
  if (!invite || !organizationId || !address) return result;
  if (!member) {
    const existingMember = await context.adapter.findOne({
      model: "member",
      where: [{ field: "organizationId", value: organizationId }],
    });
    // User creation can succeed before the first membership insert fails.
    const unavailable =
      account &&
      (account.user.emailVerified ||
        account.accounts.length > 0 ||
        (await context.adapter.findOne({
          model: "member",
          where: [{ field: "userId", value: account.user.id }],
        })));
    if (existingMember || unavailable) {
      throw new APIError("CONFLICT", {
        message: "Initial setup requires an empty organization and an unassigned owner",
      });
    }
  }
  if (invite.action === "resend" && !member) {
    throw new APIError("CONFLICT", { message: "No pending owner to resend to" });
  }
  if (!input.apply || active || (member && invite.action === "invite")) return result;
  if (
    progress?.step !== "ready" ||
    !progress.verifiedAt ||
    progress.blocked ||
    !result.files ||
    !result.executor ||
    !result.email
  ) {
    throw new APIError("CONFLICT", {
      message: "Verify onboarding and email configuration before inviting",
    });
  }
  await inviteMember(context, deps, {
    organizationId,
    email: address,
    role: "owner",
    inviter: { name: "Plana", email: invite.inviterEmail },
    ownerAction: invite.action,
  });
  return { ...result, owner: "pending", invited: true };
};

export const planaProvisionPlugin = (
  deps: InviteDeps & {
    readonly setup: SetupConfig;
    readonly setupToken: Redacted.Redacted<string> | undefined;
  },
) =>
  ({
    id: "plana-provision",
    endpoints: {
      provisionCustomer: createAuthEndpoint(
        "/plana/customer-setup",
        { method: "POST", body: Schema.toStandardSchemaV1(CustomerRequest), requireHeaders: true },
        async (ctx) => {
          const presented = ctx.headers.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? "";
          if (
            deps.setupToken === undefined ||
            presented.length === 0 ||
            !(await tokensEqualPromise(presented, Redacted.value(deps.setupToken)))
          ) {
            throw new APIError("NOT_FOUND");
          }
          const result = await provisionCustomer(ctx.context, deps, ctx.body).catch(
            (error: unknown) => {
              if (isInviteError(error)) {
                throw new APIError("CONFLICT", { message: error.message });
              }
              throw error;
            },
          );
          return ctx.json(result);
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
