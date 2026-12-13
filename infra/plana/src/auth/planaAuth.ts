import { BetterAuth } from "@alchemy.run/better-auth";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

import type { SendAccountEvent } from "./accountWebhook.ts";
import { planaProvisionPlugin, type SetupConfig } from "./customers.ts";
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
  readonly setup: SetupConfig;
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
          context.path === "/organization/remove-member" ||
          context.path === "/organization/leave",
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
    advanced: {
      // Cloudflare sets `cf-connecting-ip` on every edge request; without this BetterAuth reads
      // `x-forwarded-for` and collapses multi-hop requests into a single shared rate-limit bucket.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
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
    // Invitations are Plana's own endpoint (single-org invariant), org memberships are admin-managed,
    // and user deletion must notify the relay via `PlanaAuth.deleteUser` before touching D1 rows.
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
      /**
       * Deletes a user only after the relay has accepted the `user.deleted` account event.
       * BetterAuth's `internalAdapter.deleteUser` deletes sessions and credential accounts before
       * running `databaseHooks.user.delete.before`, so notifying the relay first keeps the user's
       * password and sign-in intact whenever the relay refuses or is unreachable.
       */
      deleteUser: Effect.fn("PlanaAuth.deleteUser")(function* (userId: string) {
        const raw = yield* instance.auth;
        const context = yield* Effect.promise(() => raw.$context);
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

/**
 * BetterAuth resolves its per-request instance from the ambient Worker runtime.
 * @effect-expect-leaking RuntimeContext
 */
export class PlanaAuth extends Context.Service<PlanaAuth, PlanaAuthInstance>()(
  "t3code-plana-policy/auth/planaAuth",
) {}

export const layer = (settings: PlanaAuthSettings) => Layer.effect(PlanaAuth, make(settings));
