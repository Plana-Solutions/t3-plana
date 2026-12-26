import type { Auth, BetterAuthPlugin } from "better-auth";
import type { Member } from "better-auth/plugins/organization";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { SendAccountEvent } from "./accountWebhook.ts";
import type { SendPlanaEmail } from "./email.ts";
import { isOrgAdminRole, primaryRole } from "@t3tools/shared/planaRoles";

type AuthContext = Awaited<Auth["$context"]>;

/** The slice of the auth context that inviting uses, so any configured instance fits. */
export interface InviteContext {
  readonly adapter: Pick<AuthContext["adapter"], "findOne" | "findMany" | "create" | "update">;
  readonly internalAdapter: Pick<
    AuthContext["internalAdapter"],
    "findUserByEmail" | "createUser" | "createVerificationValue"
  >;
}

const INVITE_LINK_DAYS = 7;
const ROLE_LABELS = { owner: "Ägare", admin: "Administratör", member: "Medlem" } as const;

type InviteRole = keyof typeof ROLE_LABELS;

export interface InviteDeps {
  readonly sendEmail: SendPlanaEmail;
  /** Builds the emailed link to the web app's set-password page for a reset token. */
  readonly setPasswordLink: (token: string) => string;
  readonly sendAccountEvent: SendAccountEvent;
}

interface InviteInput {
  readonly ownerAction?: "invite" | "resend";
  readonly organizationId: string;
  readonly email: string;
  readonly role: InviteRole;
  readonly inviterEmail: string;
}

export class InviteError extends Schema.TaggedError<InviteError>()("InviteError", {
  reason: Schema.Literals([
    "organization_not_found",
    "already_member",
    "in_other_organization",
    "email_failed",
  ]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The invitation could not be sent (${this.reason}).`;
  }
}

export const isInviteError = Schema.is(InviteError);

const newToken = (): string =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export const findMembership = (
  adapter: Pick<AuthContext["adapter"], "findOne">,
  userId: string,
  organizationId: string | null,
) =>
  adapter.findOne<Member>({
    model: "member",
    where: [
      { field: "userId", value: userId },
      ...(organizationId === null ? [] : [{ field: "organizationId", value: organizationId }]),
    ],
  });

export const findOwner = async (context: InviteContext, organizationId: string) => {
  const members = await context.adapter.findMany<Member>({
    model: "member",
    where: [
      { field: "organizationId", value: organizationId },
      { field: "role", value: "owner", operator: "contains" },
    ],
  });
  return members.find((row) => primaryRole(row.role) === "owner");
};

export const isActivated = (found: {
  readonly user: { readonly emailVerified: boolean };
  readonly accounts: ReadonlyArray<unknown>;
}): boolean => found.user.emailVerified || found.accounts.length > 0;

const ensureInvitedUser = async (context: InviteContext, email: string) => {
  const existing = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  if (existing !== null) return { ...existing, newUser: false };
  try {
    const user = await context.internalAdapter.createUser(
      {
        email,
        name: email.split("@")[0] ?? email,
        emailVerified: false,
      },
      { method: "plana-invite" },
    );
    return { user, accounts: [], newUser: true };
  } catch (error) {
    // A concurrent invite for the same email may have won the unique-email insert.
    const winner = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
    if (winner !== null) return { ...winner, newUser: false };
    throw error;
  }
};

/**
 * Invites `email` into an organization: creates the user if needed, makes them a member, and mails
 * a link where they choose a password. The link is a normal password-reset token, so inviting an
 * invitee again just sends a fresh one.
 */
export const inviteMember = async (
  context: InviteContext,
  deps: InviteDeps,
  input: InviteInput,
): Promise<void> => {
  const email = input.email.trim().toLowerCase();
  const organization = await context.adapter.findOne<{ id: string; name: string }>({
    model: "organization",
    where: [{ field: "id", value: input.organizationId }],
  });
  if (organization === null) throw new InviteError({ reason: "organization_not_found" });

  const { user, accounts, newUser } = await ensureInvitedUser(context, email);
  if ("role" in user && user.role != null && user.role !== "user") {
    throw new InviteError({ reason: "in_other_organization" });
  }
  const initialOwner = input.ownerAction === "invite";
  const activated = isActivated({ user, accounts });
  const pendingMembership = async () => {
    const memberships = await context.adapter.findMany<Member>({
      model: "member",
      where: [{ field: "userId", value: user.id }],
    });
    if (memberships.some((member) => member.organizationId !== organization.id)) {
      throw new InviteError({ reason: "in_other_organization" });
    }
    const current = memberships[0];
    if (current && (activated || initialOwner)) throw new InviteError({ reason: "already_member" });
    return current;
  };

  let member = await pendingMembership();
  if (
    (input.ownerAction === "resend" && primaryRole(member?.role) !== "owner") ||
    (initialOwner && activated)
  ) {
    throw new InviteError({ reason: "already_member" });
  }
  if (!member) {
    const data = { id: user.id, orgId: organization.id };
    // Removing a member deletes the auth row but retains the sandbox's company binding.
    if (!newUser) {
      const check = await Effect.runPromise(
        deps.sendAccountEvent({ type: "member.check", data }).pipe(Effect.result),
      );
      if (Result.isFailure(check)) {
        if (check.failure.status === 409)
          throw new InviteError({ reason: "in_other_organization" });
        throw new APIError("SERVICE_UNAVAILABLE", {
          message: "Could not verify workspace access. Retry the invitation.",
        });
      }
    }
    try {
      await context.adapter.create({
        model: "member",
        // Concurrent first invites to different addresses must contend for one D1 primary key.
        forceAllowId: initialOwner,
        data: {
          ...(initialOwner ? { id: `initial-owner-${organization.id}` } : {}),
          organizationId: organization.id,
          userId: user.id,
          role: input.role,
          createdAt: DateTime.toDate(DateTime.nowUnsafe()),
        },
      });
    } catch (error) {
      // A concurrent invite can win the unique userId insert. Apply the same rules to its row.
      member = await pendingMembership();
      if (!member) {
        if (initialOwner && (await findOwner(context, organization.id)))
          throw new InviteError({ reason: "already_member" });
        throw error;
      }
    }
    if (!member) {
      await Effect.runPromise(
        deps.sendAccountEvent({ type: "user.created", data }).pipe(Effect.ignore),
      );
    }
  }

  const role = primaryRole(member?.role) === "owner" ? "owner" : input.role;
  if (member && role !== member.role) {
    await context.adapter.update({
      model: "member",
      where: [{ field: "id", value: member.id }],
      update: { role },
    });
  }

  const token = newToken();
  await context.internalAdapter.createVerificationValue({
    value: user.id,
    identifier: `reset-password:${token}`,
    expiresAt: DateTime.toDate(DateTime.add(DateTime.nowUnsafe(), { days: INVITE_LINK_DAYS })),
  });
  const inviteLink = deps.setPasswordLink(token);
  const company = organization.name.replace(/[\r\n]+/g, " ");
  const sent = await Effect.runPromiseExit(
    deps.sendEmail({
      template: "invitation",
      to: email,
      subject: `Du har blivit inbjuden till ${company} på Plana`,
      text: [
        `${input.inviterEmail} har bjudit in dig till ${company} på Plana.`,
        `Din roll är ${ROLE_LABELS[role]}.`,
        "",
        `Välj ett lösenord inom ${INVITE_LINK_DAYS} dagar för att komma igång.`,
        inviteLink,
      ].join("\n"),
    }),
  );
  if (Exit.isFailure(sent)) throw new InviteError({ reason: "email_failed", cause: sent.cause });
};

export const Email = Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/));

const InviteBody = Schema.toStandardSchemaV1(
  Schema.Struct({
    email: Email,
    role: Schema.Literals(["admin", "member"]),
  }),
);

const REFUSALS = {
  organization_not_found: ["BAD_REQUEST", "No active organization."],
  already_member: ["CONFLICT", "This person is already a member."],
  in_other_organization: ["CONFLICT", "This person cannot be invited."],
  email_failed: ["INTERNAL_SERVER_ERROR", "The invitation email could not be sent."],
} as const;

/** `POST /plana/invite-member`: how an organization owner or admin adds a person. */
export const planaInvitePlugin = (deps: InviteDeps) =>
  ({
    id: "plana-invite",
    // Enforce Plana's single-organization invariant at the D1 level so concurrent invites cannot
    // attach one user to two organizations or create duplicate memberships.
    schema: {
      member: {
        fields: {},
        indexes: [{ name: "plana_member_userId_unique", fields: ["userId"], unique: true }],
      },
    },
    endpoints: {
      inviteMember: createAuthEndpoint(
        "/plana/invite-member",
        { method: "POST", body: InviteBody, use: [sessionMiddleware] },
        async (ctx) => {
          const { user, session } = ctx.context.session;
          const organizationId =
            "activeOrganizationId" in session ? session.activeOrganizationId : undefined;
          if (
            typeof organizationId !== "string" ||
            !isOrgAdminRole(
              (await findMembership(ctx.context.adapter, user.id, organizationId))?.role,
            )
          ) {
            throw new APIError("FORBIDDEN", { message: "Only organization admins can invite." });
          }
          await inviteMember(ctx.context, deps, {
            organizationId,
            email: ctx.body.email,
            role: ctx.body.role,
            inviterEmail: user.email,
          }).catch((error: unknown) => {
            if (isInviteError(error)) {
              const [status, message] = REFUSALS[error.reason];
              throw new APIError(status, { message });
            }
            throw error;
          });
          return ctx.json({ ok: true });
        },
      ),
    },
    rateLimit: [{ pathMatcher: (path) => path === "/plana/invite-member", window: 60, max: 10 }],
  }) satisfies BetterAuthPlugin;
