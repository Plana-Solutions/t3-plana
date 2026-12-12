import type { Auth, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, sessionMiddleware } from "better-auth/api";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import type { SendPlanaEmail } from "./email.ts";
import { isOrgAdminRole } from "./roles.ts";

type AuthContext = Awaited<Auth["$context"]>;
type MemberRow = { id: string; organizationId: string; role: string };

export interface InviteContext {
  readonly baseURL: AuthContext["baseURL"];
  readonly adapter: Pick<AuthContext["adapter"], "findOne" | "findMany" | "create" | "update">;
  readonly internalAdapter: Pick<
    AuthContext["internalAdapter"],
    "findUserByEmail" | "createUser" | "createVerificationValue"
  >;
}

const INVITE_LINK_DAYS = 7;
const ROLE_LABELS = { owner: "Ägare", admin: "Administratör", member: "Medlem" } as const;
export type InviteRole = keyof typeof ROLE_LABELS;

export interface InviteDeps {
  readonly sendEmail: SendPlanaEmail;
  readonly setPasswordLink: (token: string) => string;
  readonly onMemberAdded?: (member: {
    readonly userId: string;
    readonly organizationId: string;
  }) => Promise<void>;
}

export interface InviteInput {
  readonly organizationId: string;
  readonly email: string;
  readonly role: InviteRole;
  readonly inviter: { readonly name: string; readonly email: string };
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

const newToken = () =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");

export const ensureInvitedUser = async (context: InviteContext, email: string) => {
  const existing = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  if (existing !== null) return existing;
  try {
    const user = await context.internalAdapter.createUser(
      { email, name: email.split("@")[0] ?? email, emailVerified: false },
      { method: "plana-invite" },
    );
    return { user, accounts: [] };
  } catch (error) {
    const winner = await context.internalAdapter.findUserByEmail(email, { includeAccounts: true });
    if (winner !== null) return winner;
    throw error;
  }
};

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

  const { user, accounts } = await ensureInvitedUser(context, email);
  const hasPassword = accounts.some((a) => a.providerId === "credential" && a.password);
  const readSingleOrgMember = async () => {
    const rows = await context.adapter.findMany<MemberRow>({
      model: "member",
      where: [{ field: "userId", value: user.id }],
    });
    if (rows.some((m) => m.organizationId !== organization.id)) {
      throw new InviteError({ reason: "in_other_organization" });
    }
    return rows[0];
  };

  let existing = await readSingleOrgMember();
  let role: InviteRole = existing?.role === "owner" ? "owner" : input.role;
  if (existing === undefined) {
    try {
      await context.adapter.create({
        model: "member",
        data: {
          organizationId: organization.id,
          userId: user.id,
          role,
          createdAt: DateTime.toDate(DateTime.nowUnsafe()),
        },
      });
      await deps.onMemberAdded?.({ userId: user.id, organizationId: organization.id });
    } catch (error) {
      // `plana_member_userId_unique` enforces one membership per user; re-read winning row.
      existing = await readSingleOrgMember();
      if (existing === undefined) throw error;
    }
  }
  if (existing !== undefined) {
    if (hasPassword) throw new InviteError({ reason: "already_member" });
    role = existing.role === "owner" ? "owner" : input.role;
    await context.adapter.update({
      model: "member",
      where: [{ field: "id", value: existing.id }],
      update: { role },
    });
  }

  const token = newToken();
  await context.internalAdapter.createVerificationValue({
    value: user.id,
    identifier: `reset-password:${token}`,
    expiresAt: DateTime.toDate(DateTime.add(DateTime.nowUnsafe(), { days: INVITE_LINK_DAYS })),
  });
  const sent = await Effect.runPromiseExit(
    deps.sendEmail({
      template: "invitation",
      to: email,
      subject: `Du har blivit inbjuden till ${organization.name} på Plana`,
      variables: {
        inviteLink: deps.setPasswordLink(token),
        inviterName: input.inviter.name,
        inviterEmail: input.inviter.email,
        organizationName: organization.name,
        role: ROLE_LABELS[role],
        appName: "Plana",
        expirationDays: String(INVITE_LINK_DAYS),
      },
    }),
  );
  if (Exit.isFailure(sent)) throw new InviteError({ reason: "email_failed", cause: sent.cause });
};

const InviteBody = Schema.toStandardSchemaV1(
  Schema.Struct({
    email: Schema.String.check(Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)),
    role: Schema.Literals(["admin", "member"]),
  }),
);

const REFUSALS = {
  organization_not_found: ["BAD_REQUEST", "No active organization."],
  already_member: ["CONFLICT", "This person is already a member."],
  in_other_organization: ["CONFLICT", "This person cannot be invited."],
  email_failed: ["INTERNAL_SERVER_ERROR", "The invitation email could not be sent."],
} as const;

export const planaInvitePlugin = (deps: InviteDeps) =>
  ({
    id: "plana-invite",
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
          const organizationId: unknown = (session as Record<string, unknown>).activeOrganizationId;
          const caller =
            typeof organizationId === "string"
              ? await ctx.context.adapter.findOne<{ role: string }>({
                  model: "member",
                  where: [
                    { field: "organizationId", value: organizationId },
                    { field: "userId", value: user.id },
                  ],
                })
              : null;
          if (typeof organizationId !== "string" || !caller || !isOrgAdminRole(caller.role)) {
            throw new APIError("FORBIDDEN", { message: "Only organization admins can invite." });
          }
          await inviteMember(ctx.context, deps, {
            organizationId,
            email: ctx.body.email,
            role: ctx.body.role,
            inviter: { name: user.name, email: user.email },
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
