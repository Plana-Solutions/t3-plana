import { BetterAuth } from "@alchemy.run/better-auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import type { SendAccountEvent } from "./accountWebhook.ts";
import { planaProvisionPlugin } from "./customers.ts";
import type { SendPlanaEmail } from "./email.ts";
import { planaInvitePlugin, type InviteDeps } from "./invite.ts";
import { primaryRole } from "./roles.ts";

export const PLANA_AUTH_BASE_PATH = "/api/plana-auth";

/**
 * Links straight to the web page. Not `?token=`, which T3's client reads as a pairing token and
 * strips before the page can use it.
 */
export const setPasswordLink = (baseURL: string, token: string) =>
  `${baseURL}/set-password?reset=${encodeURIComponent(token)}`;

export interface PlanaAuthSettings {
  /** Public origin of the dashboard, which also serves `/api/plana-auth/*`. */
  readonly baseURL: string;
  /** `aud` of the JWTs `/token` issues: what the relay and the policy API check. */
  readonly audience: string;
  readonly sendEmail: SendPlanaEmail;
  /** Tells the relay about new members and deleted users. */
  readonly sendAccountEvent: SendAccountEvent;
  /** Enables `POST /plana/provision-customer` for `scripts/auth-setup.ts`. */
  readonly setupToken?: Redacted.Redacted<string> | undefined;
  /** Tests only. A deploy leaves it out, and the wrapper provisions a stable secret itself. */
  readonly secret?: Redacted.Redacted<string> | undefined;
}

const RESET_EMAIL_SUBJECT = "Återställ ditt lösenord för Plana";

/**
 * The session carries the role it was created with, so a role change or removal has to end that
 * person's sessions; otherwise an old admin session would keep minting admin tokens.
 */
const endSessionsOnMembershipChange = {
  id: "plana-membership-sessions",
  hooks: {
    after: [
      {
        matcher: (context) =>
          context.path === "/organization/update-member-role" ||
          context.path === "/organization/remove-member",
        handler: createAuthMiddleware(async (ctx) => {
          const returned: unknown = ctx.context.returned;
          if (returned === null || typeof returned !== "object" || isAPIError(returned)) return;
          const changed = "member" in returned ? returned.member : returned;
          if (changed !== null && typeof changed === "object" && "userId" in changed) {
            if (typeof changed.userId === "string") {
              await ctx.context.internalAdapter.deleteUserSessions(changed.userId);
            }
          }
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

/** Requires a `@alchemy.run/better-auth` `Database` layer (`CloudflareD1`, `Memory`). */
export const make = (settings: PlanaAuthSettings) => {
  const baseURL = settings.baseURL.replace(/\/+$/, "");
  const inviteDeps: InviteDeps = {
    sendEmail: settings.sendEmail,
    setPasswordLink: (token) => setPasswordLink(baseURL, token),
    // Best effort: without it, the app's own ensure makes the sandbox on first launch.
    onMemberAdded: ({ userId, organizationId }) =>
      Effect.runPromise(
        settings
          .sendAccountEvent({ type: "user.created", data: { id: userId, orgId: organizationId } })
          .pipe(Effect.ignore),
      ),
  };
  return BetterAuth({
    basePath: PLANA_AUTH_BASE_PATH,
    baseURL,
    trustedOrigins: [baseURL],
    ...(settings.secret === undefined ? {} : { secret: settings.secret }),
    // Nobody signs themselves up: people exist because an organization admin invited them.
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      sendResetPassword: ({ user, token }) =>
        Effect.runPromise(
          settings.sendEmail({
            template: "reset-password",
            to: user.email,
            subject: RESET_EMAIL_SUBJECT,
            variables: {
              resetLink: setPasswordLink(baseURL, token),
              userEmail: user.email,
              userName: user.name,
              appName: "Plana",
              expirationMinutes: "60",
            },
          }),
        ),
    },
    rateLimit: { enabled: true, storage: "database" },
    // Invitations are Plana's own endpoint, which keeps a person in a single organization.
    disabledPaths: ["/organization/invite-member", "/organization/accept-invitation"],
    session: {
      additionalFields: {
        activeOrganizationRole: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        delete: {
          // The relay must record the deletion first; if it can't, the user stays and the
          // deletion can be retried, so the relay's cleanup is never skipped.
          before: async (user) => {
            await Effect.runPromise(
              settings.sendAccountEvent({
                type: "user.deleted",
                data: { id: user.id, email: user.email },
              }),
            );
          },
        },
      },
      session: {
        create: {
          before: async (session, ctx) => {
            const membership = await ctx?.context.adapter.findOne<{
              organizationId: string;
              role: string;
            }>({ model: "member", where: [{ field: "userId", value: session.userId }] });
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
      // Only Plana creates organizations, and an organization id is the policy `orgId`, so it
      // cannot be deleted and its slug (the customer key) cannot change.
      organization({
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        organizationHooks: {
          beforeUpdateOrganization: async ({ organization: changes }) => {
            if (changes.slug !== undefined) {
              throw new APIError("BAD_REQUEST", { message: "The organization slug is fixed." });
            }
          },
        },
      }),
      jwt({
        jwks: { keyPairConfig: { alg: "EdDSA", crv: "Ed25519" } },
        jwt: {
          issuer: baseURL,
          audience: settings.audience,
          definePayload: ({ user, session }) => ({
            email: user.email,
            org_id:
              typeof session.activeOrganizationId === "string"
                ? session.activeOrganizationId
                : null,
            org_role: primaryRole(session.activeOrganizationRole),
          }),
        },
      }),
      planaInvitePlugin(inviteDeps),
      planaProvisionPlugin({ ...inviteDeps, setupToken: settings.setupToken }),
      endSessionsOnMembershipChange,
    ],
  });
};

export type PlanaAuthInstance = Effect.Success<ReturnType<typeof make>>;

/**
 * BetterAuth resolves its per-request instance from the ambient Worker runtime.
 * @effect-expect-leaking RuntimeContext
 */
export class PlanaAuth extends Context.Service<PlanaAuth, PlanaAuthInstance>()(
  "t3code-plana-policy/auth/planaAuth",
) {}

export const layer = (settings: PlanaAuthSettings) => Layer.effect(PlanaAuth, make(settings));
