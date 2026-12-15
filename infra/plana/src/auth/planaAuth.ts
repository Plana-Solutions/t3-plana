import { BetterAuth } from "@alchemy.run/better-auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { platformAdmin, platformGuard } from "./platform.ts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import type { SendAccountEvent } from "./accountWebhook.ts";
import { planaProvisionPlugin, type SetupConfig } from "./customers.ts";
import type { SendPlanaEmail } from "./email.ts";
import { planaInvitePlugin, type InviteDeps } from "./invite.ts";
import { primaryRole } from "@t3tools/shared/planaRoles";

export const PLANA_AUTH_BASE_PATH = "/api/plana-auth";

// Use `?reset=` rather than `?token=`, which T3's client consumes and strips as a pairing token.
export const setPasswordLink = (baseURL: string, token: string) =>
  `${baseURL}/set-password?reset=${encodeURIComponent(token)}`;

export interface PlanaAuthSettings {
  readonly baseURL: string;
  readonly audience: string;
  readonly sendEmail: SendPlanaEmail;
  readonly sendAccountEvent: SendAccountEvent;
  readonly setup: SetupConfig;
  readonly setupToken?: Redacted.Redacted<string> | undefined;
  readonly secret?: Redacted.Redacted<string> | undefined;
}

const MEMBERSHIP_CHANGE_PATHS = new Set([
  "/organization/update-member-role",
  "/organization/remove-member",
  "/organization/leave",
]);

// End sessions on role change/removal so stale admin sessions stop minting admin tokens.
const endSessionsOnMembershipChange = {
  id: "plana-membership-sessions",
  hooks: {
    after: [
      {
        matcher: (ctx) => ctx.path !== undefined && MEMBERSHIP_CHANGE_PATHS.has(ctx.path),
        handler: createAuthMiddleware(async (ctx) => {
          const returned: unknown = ctx.context.returned;
          if (!returned || typeof returned !== "object" || isAPIError(returned)) return;
          const changed = "member" in returned ? returned.member : returned;
          if (
            changed &&
            typeof changed === "object" &&
            "userId" in changed &&
            typeof changed.userId === "string"
          ) {
            await ctx.context.internalAdapter.deleteUserSessions(changed.userId);
          }
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

export const make = (settings: PlanaAuthSettings) => {
  const baseURL = settings.baseURL.replace(/\/+$/, "");
  const inviteDeps: InviteDeps = {
    sendEmail: settings.sendEmail,
    setPasswordLink: (token) => setPasswordLink(baseURL, token),
    onMemberAdded: ({ userId, organizationId }) =>
      Effect.runPromise(
        settings
          .sendAccountEvent({ type: "user.created", data: { id: userId, orgId: organizationId } })
          .pipe(Effect.ignore),
      ),
  };
  const workspaceJwt = jwt({
    jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } },
    jwt: {
      issuer: baseURL,
      audience: settings.audience,
      definePayload: ({ user, session }) => {
        if (session.impersonatedBy || typeof session.activeOrganizationId !== "string")
          throw new APIError("FORBIDDEN");
        return {
          email: user.email,
          org_id: session.activeOrganizationId,
          org_role: primaryRole(session.activeOrganizationRole),
        };
      },
    },
  });
  // Better Auth also signs a relay token on get-session, independently of /token.
  workspaceJwt.hooks.after = workspaceJwt.hooks.after.map((hook) => ({
    ...hook,
    matcher: (ctx) => {
      const session = ctx.context.session?.session;
      return !!session?.activeOrganizationId && !session.impersonatedBy && hook.matcher(ctx);
    },
  }));
  return BetterAuth({
    basePath: PLANA_AUTH_BASE_PATH,
    baseURL,
    trustedOrigins: [baseURL],
    ...(settings.secret === undefined ? {} : { secret: settings.secret }),
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      sendResetPassword: ({ user, token }) =>
        Effect.runPromise(
          settings.sendEmail({
            template: "reset-password",
            to: user.email,
            subject: "Återställ ditt lösenord för Plana",
            text: [
              "Välj ett nytt lösenord för Plana. Länken gäller i en timme.",
              setPasswordLink(baseURL, token),
              "",
              "Om du inte har begärt ett nytt lösenord kan du ignorera mejlet.",
            ].join("\n"),
          }),
        ),
    },
    rateLimit: { enabled: true, storage: "database" },
    disabledPaths: [
      "/organization/invite-member",
      "/organization/accept-invitation",
      "/organization/leave",
      "/delete-user",
    ],
    session: {
      additionalFields: {
        activeOrganizationRole: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      account: {
        create: {
          after: async (account, ctx) => {
            if (ctx?.path !== "/reset-password") return;
            await ctx.context.internalAdapter.updateUser(account.userId, { emailVerified: true });
          },
        },
      },
      session: {
        update: {
          before: async (_, ctx) => {
            // Better Auth can extend a short session if the dont_remember cookie is lost.
            if (ctx?.context.session?.session.impersonatedBy) return false;
          },
        },
        delete: {
          after: async (session, ctx) => {
            if (ctx && typeof session.impersonatedBy === "string") {
              await ctx.context.adapter.create({
                model: "platformAudit",
                data: {
                  actorId: session.impersonatedBy,
                  targetId: session.userId,
                  action: "stop",
                  createdAt: DateTime.toDate(DateTime.nowUnsafe()),
                },
              });
            }
          },
        },
        create: {
          before: async (session, ctx) => {
            const membership = await ctx?.context.adapter.findOne<{
              organizationId: string;
              role: string;
            }>({ model: "member", where: [{ field: "userId", value: session.userId }] });
            if (ctx && typeof session.impersonatedBy === "string") {
              if (!membership) throw new APIError("FORBIDDEN");
              await ctx.context.adapter.create({
                model: "platformAudit",
                data: {
                  actorId: session.impersonatedBy,
                  targetId: session.userId,
                  action: "start",
                  createdAt: DateTime.toDate(DateTime.nowUnsafe()),
                },
              });
            }
            return {
              data: {
                ...session,
                activeOrganizationId: membership?.organizationId ?? null,
                activeOrganizationRole: membership?.role ?? null,
              },
            };
          },
        },
      },
    },
    plugins: [
      platformAdmin,
      organization({
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        organizationHooks: {
          beforeUpdateMemberRole: async ({ newRole }) => {
            if (newRole !== "owner" && newRole !== "admin" && newRole !== "member")
              throw new APIError("FORBIDDEN");
          },
          beforeRemoveMember: async ({ member }) => {
            const stopped = await Effect.runPromise(
              settings
                .sendAccountEvent({
                  type: "member.removed",
                  data: { id: member.userId, orgId: member.organizationId, memberId: member.id },
                })
                .pipe(Effect.isSuccess),
            );
            if (!stopped)
              throw new APIError("SERVICE_UNAVAILABLE", {
                message: "Could not revoke sandbox access. Retry removing the member.",
              });
          },
          beforeUpdateOrganization: async ({ organization: changes }) => {
            if (changes.slug !== undefined) {
              throw new APIError("BAD_REQUEST", { message: "The organization slug is fixed." });
            }
          },
        },
      }),
      workspaceJwt,
      platformGuard,
      planaInvitePlugin(inviteDeps),
      planaProvisionPlugin({
        ...inviteDeps,
        setup: settings.setup,
        setupToken: settings.setupToken,
      }),
      endSessionsOnMembershipChange,
    ],
  }).pipe(
    Effect.map((instance) => ({
      ...instance,
      canInspect: (userId: string) =>
        instance.api
          .userHasPermission({ body: { userId, permissions: { orchestration: ["inspect"] } } })
          .pipe(
            Effect.map((result) => result.success),
            Effect.orElseSucceed(() => false),
          ),
      // Notify relay before BetterAuth deletes sessions/credentials so relay refusal leaves login intact.
      deleteUser: Effect.fn("PlanaAuth.deleteUser")(function* (userId: string) {
        const context = yield* instance.auth.pipe(
          Effect.flatMap((raw) => Effect.promise(() => raw.$context)),
        );
        const user = yield* Effect.promise(() => context.internalAdapter.findUserById(userId));
        if (user === null) return;
        yield* settings.sendAccountEvent({
          type: "user.deleted",
          data: { id: user.id, email: user.email },
        });
        yield* Effect.promise(() => context.internalAdapter.deleteUser(userId));
      }),
    })),
  );
};

export type PlanaAuthInstance = Effect.Success<ReturnType<typeof make>>;

/** @effect-expect-leaking RuntimeContext */
export class PlanaAuth extends Context.Service<PlanaAuth, PlanaAuthInstance>()(
  "t3code-plana-policy/auth/planaAuth",
) {}

export const layer = (settings: PlanaAuthSettings) => Layer.effect(PlanaAuth, make(settings));
