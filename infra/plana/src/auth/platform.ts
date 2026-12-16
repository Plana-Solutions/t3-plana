import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { primaryRole } from "@t3tools/shared/planaRoles";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
  sessionMiddleware,
} from "better-auth/api";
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
  superadmin: access.newRole({ user: ["list"], orchestration: ["inspect"] }),
};

export const platformAdmin = admin({
  ac: access,
  roles,
  adminRoles: ["superadmin", "developer", "support"],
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
  endpoints: {
    previewAccount: createAuthEndpoint(
      "/plana/preview-account",
      {
        method: "POST",
        body: Schema.toStandardSchemaV1(Schema.Struct({ userId: Schema.NonEmptyString })),
        use: [sessionMiddleware],
      },
      async (ctx) => {
        const { user, session } = ctx.context.session;
        if (
          !user.emailVerified ||
          !("role" in user) ||
          user.role !== "superadmin" ||
          ("impersonatedBy" in session && session.impersonatedBy)
        )
          throw new APIError("FORBIDDEN");
        const target = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
        if (!target || ("role" in target && target.role != null && target.role !== "user"))
          throw new APIError("NOT_FOUND");
        const member = await ctx.context.adapter.findOne<{ organizationId: string; role: string }>({
          model: "member",
          where: [{ field: "userId", value: target.id }],
        });
        if (!member) throw new APIError("NOT_FOUND");
        await ctx.context.adapter.create({
          model: "platformAudit",
          data: {
            actorId: user.id,
            targetId: target.id,
            action: "preview",
            createdAt: DateTime.toDate(DateTime.nowUnsafe()),
          },
        });
        ctx.setHeader("Cache-Control", "no-store");
        return ctx.json({
          email: target.email,
          organizationId: member.organizationId,
          companyRole: primaryRole(member.role),
        });
      },
    ),
  },
  hooks: {
    before: [
      {
        matcher: (ctx) => ctx.path !== "/get-session" && !!ctx.headers?.has("cookie"),
        handler: createAuthMiddleware(async (ctx) => {
          const current = await getSessionFromCtx(ctx, { disableRefresh: true });
          if (!current) return;
          const actor = current.session.impersonatedBy;
          if (typeof actor === "string") {
            if (ctx.path === "/sign-out") return;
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
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;
