import type { BetterAuthPlugin, GenericEndpointContext } from "better-auth";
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

// The Admin plugin only exposes its original login through stopImpersonating.
// Keep its signed token:remember-me format at this boundary.
async function originalAdmin(ctx: GenericEndpointContext) {
  const { name } = ctx.context.createAuthCookie("admin_session");
  const signed = await ctx.getSignedCookie(name, ctx.context.secret);
  const token = signed && signed.split(":", 1)[0];
  if (!token) return null;
  const [login] = await ctx.context.internalAdapter.findSessions([token], {
    onlyActiveSessions: true,
  });
  const user = login?.user;
  return user && "role" in user && user.role === "admin" ? user : null;
}

const checkOperator = createAuthMiddleware(async (ctx) => {
  const actor = ctx.context.session?.session.impersonatedBy;
  if (!actor) return;
  const user = await originalAdmin(ctx);
  if (!user?.emailVerified || user.id !== actor) throw new APIError("FORBIDDEN");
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
          const adminRoute = ctx.path.startsWith("/admin/");
          const current = await getSessionFromCtx(ctx, { disableRefresh: true });
          if (!current) {
            if (adminRoute || customerRoutes.has(ctx.path)) throw new APIError("UNAUTHORIZED");
            const { sessionToken } = ctx.context.authCookies;
            if (await ctx.getSignedCookie(sessionToken.name, ctx.context.secret))
              throw new APIError("UNAUTHORIZED");
            return;
          }
          if (current.session.impersonatedBy) {
            if (!customerRoutes.has(ctx.path) && !ctx.path.startsWith("/organization/"))
              throw new APIError("FORBIDDEN");
            await checkOperator(ctx);
            return;
          }
          if (!adminRoute) return;
          if (!current.user.emailVerified) throw new APIError("FORBIDDEN");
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
