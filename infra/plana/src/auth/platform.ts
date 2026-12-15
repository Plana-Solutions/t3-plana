import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { admin, createAccessControl } from "better-auth/plugins";
import { defaultStatements } from "better-auth/plugins/admin/access";

const access = createAccessControl({
  ...defaultStatements,
  orchestration: ["inspect"],
});
const roles = {
  user: access.newRole({}),
  developer: access.newRole({ orchestration: ["inspect"] }),
  support: access.newRole({ user: ["list"] }),
  superadmin: access.newRole({ user: ["list", "impersonate"], orchestration: ["inspect"] }),
};

export const platformAdmin = admin({
  ac: access,
  roles,
  adminRoles: ["superadmin", "developer", "support"],
  impersonationSessionDuration: 600,
});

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
    after: [
      {
        matcher: (ctx) => ctx.path === "/get-session",
        handler: createAuthMiddleware(async (ctx) => {
          const session = ctx.context.session?.session;
          if (typeof session?.impersonatedBy === "string") {
            const actor = await ctx.context.internalAdapter.findUserById(session.impersonatedBy);
            if (!actor || !("role" in actor) || actor.role !== "superadmin" || !actor.emailVerified)
              throw new APIError("FORBIDDEN");
          }
        }),
      },
    ],
    before: [
      {
        matcher: (ctx) => ctx.path !== "/get-session" && !!ctx.headers?.has("cookie"),
        handler: createAuthMiddleware(async (ctx) => {
          const current = await getSessionFromCtx(ctx, { disableRefresh: true });
          if (!current) return;
          const actor = current.session.impersonatedBy;
          if (typeof actor === "string") {
            if (ctx.path === "/admin/stop-impersonating" || ctx.path === "/sign-out") return;
            throw new APIError("FORBIDDEN");
          }
          if (
            ctx.path === "/admin/list-users" &&
            (ctx.query?.filterField !== "email" ||
              ctx.query?.filterOperator !== "eq" ||
              typeof ctx.query?.filterValue !== "string" ||
              !ctx.query.filterValue)
          )
            throw new APIError("FORBIDDEN");
          if (ctx.path === "/token" && !current.session.activeOrganizationId)
            throw new APIError("FORBIDDEN");
          if (ctx.path?.startsWith("/admin/") && !current.user.emailVerified)
            throw new APIError("FORBIDDEN");
          if (ctx.path === "/admin/impersonate-user") {
            if (current.user.role !== "superadmin") throw new APIError("FORBIDDEN");
          }
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
