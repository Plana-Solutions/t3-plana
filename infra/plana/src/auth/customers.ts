import type * as Effect from "effect/Effect";

import type { PlanaAuthInstance } from "./planaAuth.ts";
import { ensureInvitedUser, inviteMember, isInviteError, type InviteDeps } from "./invite.ts";

type RawAuth = Effect.Success<PlanaAuthInstance["auth"]>;

export interface CustomerInput {
  /** The customer key, such as `genova`. Setup finds the organization by it; access never does. */
  readonly slug: string;
  readonly name: string;
  readonly adminEmail: string;
  readonly inviter: { readonly name: string; readonly email: string };
}

export interface CustomerResult {
  readonly organizationId: string;
  readonly created: boolean;
  /** False when the admin has already set a password, so there was nothing to send. */
  readonly invited: boolean;
}

/**
 * Creates a customer organization (its first admin becomes the owner) and invites that admin.
 * Safe to run again: an existing organization is kept, and the admin gets a fresh link only if
 * they have not set a password yet.
 */
export const provisionCustomer = async (
  auth: RawAuth,
  deps: InviteDeps,
  input: CustomerInput,
): Promise<CustomerResult> => {
  const context = await auth.$context;
  const email = input.adminEmail.trim().toLowerCase();
  const existing = await context.adapter.findOne<{ id: string }>({
    model: "organization",
    where: [{ field: "slug", value: input.slug }],
  });
  const organization =
    existing ??
    (await (async () => {
      const { user } = await ensureInvitedUser(context, email);
      return auth.api.createOrganization({
        body: { name: input.name, slug: input.slug, userId: user.id },
      });
    })());
  if (organization === null) throw new Error(`Could not create organization ${input.slug}.`);
  const created = existing === null;
  try {
    await inviteMember(context, deps, {
      organizationId: organization.id,
      email,
      role: created ? "owner" : "admin",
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
