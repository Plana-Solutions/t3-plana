import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { inviteMember, isInviteError, type InviteContext, type InviteDeps } from "./invite.ts";

export interface CustomerInput {
  /** The customer key, such as `genova`. Setup finds the organization by it; access never does. */
  readonly slug: string;
  readonly name: string;
  readonly adminEmail: string;
  readonly inviter: { readonly name: string; readonly email: string };
}

export interface CustomerResult {
  /** Null only on a dry run for an organization that does not exist yet. */
  readonly organizationId: string | null;
  readonly created: boolean;
  /** False when the admin has already set a password, so there was nothing to send. */
  readonly invited: boolean;
}

type ProvisionContext = InviteContext & {
  readonly adapter: Pick<InviteContext["adapter"], "findOne" | "create">;
};

/**
 * The organization has no owner yet, or this person is it. A re-run after a failed first run (the
 * email bounced, say) must not demote the owner to admin.
 */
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

/**
 * Creates a customer organization (its first admin becomes the owner) and invites that admin.
 * Safe to run again: an existing organization is kept, and the admin gets a fresh link only if
 * they have not set a password yet. Without `apply` nothing is written or sent.
 */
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
  } catch (error) {
    if (isInviteError(error) && error.reason === "already_member") {
      return { organizationId: organization.id, created, invited: false };
    }
    throw error;
  }
  return { organizationId: organization.id, created, invited: true };
};

const ProvisionBody = Schema.toStandardSchemaV1(
  Schema.Struct({
    slug: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
    name: Schema.String.check(Schema.isNonEmpty()),
    adminEmail: Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)),
    inviterEmail: Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)),
    apply: Schema.Boolean,
  }),
);

const encoder = new TextEncoder();

const tokensEqual = async (left: string, right: string) => {
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
};

/**
 * `POST /plana/provision-customer`: how `scripts/auth-setup.ts` creates a customer organization.
 * Runs in the Worker so it writes the deployed D1 database and sends mail with the Worker's key.
 * Off unless `PLANA_AUTH_SETUP_TOKEN` is set; the caller sends it as a bearer token.
 */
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
            deps.setupToken === undefined ||
            presented.length === 0 ||
            !(await tokensEqual(presented, Redacted.value(deps.setupToken)))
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
            if (isInviteError(error)) {
              throw new APIError("CONFLICT", { message: error.message });
            }
            throw error;
          });
          return ctx.json(result);
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
