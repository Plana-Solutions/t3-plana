import * as DateTime from "effect/DateTime";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { admin, createAccessControl } from "better-auth/plugins";
import { adminAc, defaultStatements } from "better-auth/plugins/admin/access";

const access = createAccessControl({
  ...defaultStatements,
  orchestration: ["inspect"],
});

export const platformAdmin = admin({
  ac: access,
  roles: {
    user: access.newRole({}),
    pending: access.newRole({}),
    developer: access.newRole({ orchestration: ["inspect"] }),
    support: access.newRole({ user: ["list"] }),
    admin: access.newRole({ ...adminAc.statements, orchestration: ["inspect"] }),
  },
  adminRoles: ["admin", "developer", "support", "pending"],
  impersonationSessionDuration: 600,
});

const checkOperator = createAuthMiddleware(async (ctx) => {
  const actor = ctx.context.session?.session.impersonatedBy;
  if (!actor) return;
  // Better Auth keeps the original login in this signed cookie until stopImpersonating.
  const cookie = ctx.context.createAuthCookie("admin_session");
  const original = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  const token = original && original.split(":")[0];
  const login = token && (await ctx.context.internalAdapter.findSession(token));
  if (
    !login ||
    login.session.expiresAt <= DateTime.toDate(DateTime.nowUnsafe()) ||
    login.user.id !== actor ||
    !login.user.emailVerified ||
    !("role" in login.user) ||
    login.user.role !== "admin"
  )
    throw new APIError("FORBIDDEN");
});

// Workspace actions use the customer's permissions. Keep credentials and recovery under their control.
const customerRoutes = new Set(["/token", "/plana/invite-member"]);

export const platformGuard = {
  id: "plana-platform",
  schema: {
    platformAudit: {
      fields: {
        actorId: { type: "string", required: true },
        targetId: { type: "string", required: true },
        action: { type: "string", required: true },
        createdAt: { type: "date", required: true },
      },
    },
  },
  hooks: {
    after: [{ matcher: (ctx) => ctx.path === "/get-session", handler: checkOperator }],
    before: [
      {
        matcher: (ctx) =>
          !!ctx.request &&
          !!ctx.path &&
          !["/get-session", "/sign-out", "/sign-in/email", "/admin/stop-impersonating"].includes(
            ctx.path,
          ) &&
          (!!ctx.headers?.has("cookie") || ctx.path.startsWith("/admin/")),
        handler: createAuthMiddleware(async (ctx) => {
          const current = await getSessionFromCtx(ctx, { disableRefresh: true });
          if (!current) {
            if (
              ctx.path.startsWith("/admin/") ||
              customerRoutes.has(ctx.path) ||
              (await ctx.getSignedCookie(
                ctx.context.authCookies.sessionToken.name,
                ctx.context.secret,
              ))
            )
              throw new APIError("UNAUTHORIZED");
            return;
          }
          const actor = current.session.impersonatedBy;
          if (actor) {
            if (!customerRoutes.has(ctx.path) && !ctx.path.startsWith("/organization/"))
              throw new APIError("FORBIDDEN");
            await checkOperator(ctx);
            return;
          }
          if (ctx.path.startsWith("/admin/") && !current.user.emailVerified)
            throw new APIError("FORBIDDEN");
          if (
            ctx.path === "/admin/list-users" &&
            current.user.role !== "admin" &&
            (ctx.query?.filterField !== "email" ||
              ctx.query?.filterOperator !== "eq" ||
              typeof ctx.query.filterValue !== "string" ||
              !ctx.query.filterValue)
          )
            throw new APIError("FORBIDDEN");
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
