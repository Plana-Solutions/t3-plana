import { tokensEqualPromise } from "../sandboxBackup.ts";
import type { AuthContext, BetterAuthPlugin } from "@better-auth/core";
import { getOrgAdapter } from "better-auth/plugins/organization";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  OutcomeProfile,
  type ReportingSelection,
  Progress,
  ProvisioningAction,
  ReportKey,
  Stage,
  reportingIdFor,
} from "../provisioning/model.ts";
import {
  Email,
  OwnerAction,
  userMemberships,
  findOwner,
  inviteMember,
  isActivated,
  type InviteDeps,
} from "./invite.ts";

const CustomerRequest = Schema.Struct({
  stage: Stage,
  action: Schema.optional(ProvisioningAction),
  slug: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  name: Schema.String.check(Schema.isNonEmpty()),
  organizationId: Schema.optional(Schema.NonEmptyString),
  consentCallback: Schema.optional(Schema.NonEmptyString),
  apply: Schema.Boolean,
  reportKey: Schema.optionalKey(ReportKey),
  outcomeProfile: Schema.optionalKey(OutcomeProfile),
  invitation: Schema.optional(
    Schema.Struct({
      action: OwnerAction,
      adminEmail: Email,
      inviterEmail: Email,
    }),
  ),
});

export type CustomerInput = typeof CustomerRequest.Type;

export const CustomerResult = Schema.Struct({
  organizationId: Schema.NullOr(Schema.String),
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
  readonly assignedDevOrgId?: string;
  readonly email: boolean;
  readonly provisioning: (
    orgId: string,
    action: typeof ProvisioningAction.Type,
    consentCallback?: string,
    selection?: ReportingSelection,
  ) => Promise<Progress | null>;
  readonly files: (orgId: string) => boolean;
  readonly executor: (orgId: string) => boolean;
}

const provisionCustomer = async (
  context: AuthContext,
  deps: InviteDeps & { setup: SetupConfig },
  input: CustomerInput,
): Promise<typeof CustomerResult.Type> => {
  const { setup } = deps;
  if (input.stage !== setup.stage) throw new APIError("CONFLICT", { message: "Stage mismatch" });
  const organizations = getOrgAdapter(context);
  let org = await organizations.findOrganizationBySlug(input.slug);
  const invite = input.invitation;
  if (
    (org && org.name !== input.name) ||
    (input.organizationId && input.organizationId !== org?.id) ||
    (invite && !input.organizationId)
  ) {
    throw new APIError("CONFLICT", { message: "Check organization ID, slug and name" });
  }
  if (
    ((input.reportKey || input.outcomeProfile) && input.action !== "start") ||
    (invite && input.action) ||
    (input.action && input.action !== "start" && !input.organizationId) ||
    (input.consentCallback !== undefined && input.action !== "consent") ||
    (input.action === "consent" && input.apply && !input.consentCallback)
  ) {
    throw new APIError("CONFLICT", {
      message: "Pin the organization and perform one action at a time",
    });
  }
  const created = !org && input.apply && (!input.action || input.action === "start");
  if (
    setup.stage === "dev" &&
    setup.assignedDevOrgId &&
    (created || (input.action === "start" && input.organizationId !== setup.assignedDevOrgId))
  ) {
    throw new APIError("CONFLICT", {
      message: "Only the assigned development organization can be provisioned",
    });
  }
  if (created) {
    org = await organizations.createOrganization({
      organization: {
        name: input.name,
        slug: input.slug,
        createdAt: DateTime.toDate(DateTime.nowUnsafe()),
      },
    });
  }
  const organizationId = org?.id ?? null;
  const member = organizationId ? await findOwner(context, organizationId) : undefined;
  const address = invite?.adminEmail.toLowerCase();
  const owner = member
    ? await context.adapter.findOne<{
        email: string;
        emailVerified: boolean;
        account?: unknown[];
      }>({
        model: "user",
        where: [{ field: "id", value: member.userId }],
        join: { account: { limit: 1 } },
      })
    : null;
  if (member && !owner) throw new APIError("CONFLICT", { message: "Owner missing user" });
  if (address && owner && owner.email.toLowerCase() !== address) {
    throw new APIError("CONFLICT", { message: "Another owner already exists" });
  }
  const active = !!owner && isActivated({ user: owner, accounts: owner.account ?? [] });
  const action = input.apply && input.action ? input.action : "status";
  if (
    action === "start" &&
    organizationId &&
    !created &&
    !(await setup.provisioning(organizationId, "status"))
  ) {
    if (
      !input.organizationId ||
      setup.files(organizationId) ||
      setup.executor(organizationId) ||
      (!(setup.stage === "dev" && setup.assignedDevOrgId === organizationId) &&
        (await organizations.countMembers({ organizationId })) > 0)
    ) {
      throw new APIError("CONFLICT", {
        message: "Existing organization requires an explicit ID and an empty configuration",
      });
    }
  }
  const selection = {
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
    const existingMember = (await organizations.countMembers({ organizationId })) > 0;
    // User creation can succeed before the first membership insert fails.
    const candidate = await context.internalAdapter.findUserByEmail(address, {
      includeAccounts: true,
    });
    const unavailable =
      candidate &&
      (isActivated(candidate) ||
        (await userMemberships(context.adapter, candidate.user.id)).length > 0);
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
    inviterEmail: invite.inviterEmail,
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
          return ctx.json(await provisionCustomer(ctx.context, deps, ctx.body));
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
