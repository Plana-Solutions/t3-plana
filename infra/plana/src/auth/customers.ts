import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { tokensEqualPromise } from "../sandboxBackup.ts";
import { inviteMember, isInviteError, type InviteContext, type InviteDeps } from "./invite.ts";

export interface CustomerInput {
  readonly slug: string;
  readonly name: string;
  readonly adminEmail: string;
  readonly inviter: { readonly name: string; readonly email: string };
}

export interface CustomerResult {
  readonly organizationId: string | null;
  readonly created: boolean;
  readonly invited: boolean;
}

type ProvisionContext = InviteContext & {
  readonly adapter: Pick<InviteContext["adapter"], "findOne" | "create">;
};

const ownedBy = async (context: ProvisionContext, organizationId: string, email: string) => {
  const owner = await context.adapter.findOne<{ userId: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: organizationId },
      { field: "role", value: "owner" },
    ],
  });
  if (owner === null) return true;
  const user = await context.adapter.findOne<{ email: string }>({
    model: "user",
    where: [{ field: "id", value: owner.userId }],
  });
  return user?.email.toLowerCase() === email.trim().toLowerCase();
};

export const provisionCustomer = async (
  context: ProvisionContext,
  deps: InviteDeps,
  input: CustomerInput,
  apply: boolean,
): Promise<CustomerResult> => {
  const existing = await context.adapter.findOne<{ id: string }>({
    model: "organization",
    where: [{ field: "slug", value: input.slug }],
  });
  if (!apply) {
    return { organizationId: existing?.id ?? null, created: existing === null, invited: false };
  }
  const organization =
    existing ??
    (await context.adapter.create<Record<string, unknown>, { id: string }>({
      model: "organization",
      data: {
        name: input.name,
        slug: input.slug,
        createdAt: DateTime.toDate(DateTime.nowUnsafe()),
      },
    }));
  const created = existing === null;
  try {
    await inviteMember(context, deps, {
      organizationId: organization.id,
      email: input.adminEmail,
      role: (await ownedBy(context, organization.id, input.adminEmail)) ? "owner" : "admin",
      inviter: input.inviter,
    });
    return { organizationId: organization.id, created, invited: true };
  } catch (error) {
    if (isInviteError(error) && error.reason === "already_member") {
      return { organizationId: organization.id, created, invited: false };
    }
    throw error;
  }
};

const emailSchema = Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/));
const ProvisionBody = Schema.toStandardSchemaV1(
  Schema.Struct({
    slug: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
    name: Schema.NonEmptyString,
    adminEmail: emailSchema,
    inviterEmail: emailSchema,
    apply: Schema.Boolean,
  }),
);

export const planaProvisionPlugin = (
  deps: InviteDeps & { readonly setupToken: Redacted.Redacted<string> | undefined },
) =>
  ({
    id: "plana-provision",
    endpoints: {
      provisionCustomer: createAuthEndpoint(
        "/plana/provision-customer",
        { method: "POST", body: ProvisionBody, requireHeaders: true },
        async (ctx) => {
          const presented = ctx.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
          if (
            !deps.setupToken ||
            !presented ||
            !(await tokensEqualPromise(presented, Redacted.value(deps.setupToken)))
          ) {
            throw new APIError("NOT_FOUND");
          }
          const result = await provisionCustomer(
            ctx.context,
            deps,
            {
              slug: ctx.body.slug,
              name: ctx.body.name,
              adminEmail: ctx.body.adminEmail.trim().toLowerCase(),
              inviter: { name: "Plana", email: ctx.body.inviterEmail },
            },
            ctx.body.apply,
          ).catch((error: unknown) => {
            if (isInviteError(error)) throw new APIError("CONFLICT", { message: error.message });
            throw error;
          });
          return ctx.json(result);
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
