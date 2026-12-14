import type { BetterAuthPlugin, User } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import * as DateTime from "effect/DateTime";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { tokensEqualPromise } from "../sandboxBackup.ts";

const AgentRequest = Schema.Struct({
  scope: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)),
  role: Schema.Literals(["admin", "member"]),
});

export const agentAuth = (key: Redacted.Redacted<string>) =>
  ({
    id: "plana-agent",
    hooks: {
      before: [
        {
          matcher: (ctx) =>
            ctx.path === "/plana/invite-member" ||
            ctx.path === "/update-user" ||
            ctx.path === "/change-email" ||
            ctx.path === "/set-password",
          handler: createAuthMiddleware(async (ctx) => {
            const current = await getSessionFromCtx(ctx);
            if (current?.user.id.startsWith("agent-")) throw new APIError("FORBIDDEN");
          }),
        },
      ],
    },
    endpoints: {
      agentSession: createAuthEndpoint(
        "/plana/agent-session",
        {
          method: "POST",
          body: Schema.toStandardSchemaV1(AgentRequest),
          requireHeaders: true,
        },
        async (ctx) => {
          const presented = ctx.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
          if (!presented || !(await tokensEqualPromise(presented, Redacted.value(key)))) {
            throw new APIError("NOT_FOUND");
          }
          const { scope, role } = ctx.body;
          const org = "agent-" + scope;
          const id = org + "-" + role;
          const email = id + "@plana.test";
          const { adapter, internalAdapter } = ctx.context;
          const now = DateTime.nowUnsafe();
          const createdAt = DateTime.toDate(now);
          // Reserved primary keys keep a colliding email or organization slug from selecting a real account.
          const organization = await adapter.findOne<{ slug: string }>({
            model: "organization",
            where: [{ field: "id", value: org }],
          });
          if (!organization) {
            await adapter.create({
              model: "organization",
              forceAllowId: true,
              data: {
                id: org,
                slug: org,
                name: "Plana Test",
                createdAt,
              },
            });
          } else if (organization.slug !== org) throw new APIError("CONFLICT");
          const user =
            (await internalAdapter.findUserById(id)) ??
            (await adapter.create<Record<string, unknown>, User>({
              model: "user",
              forceAllowId: true,
              data: {
                id,
                email,
                emailVerified: true,
                name: "Plana " + role,
                createdAt,
                updatedAt: createdAt,
              },
            }));
          if (user.id !== id || user.email !== email) throw new APIError("CONFLICT");
          const membership = await adapter.findOne<{ organizationId: string; role: string }>({
            model: "member",
            where: [{ field: "userId", value: id }],
          });
          if (!membership) {
            await adapter.create({
              model: "member",
              data: { userId: id, organizationId: org, role, createdAt },
            });
          } else if (membership.organizationId !== org || membership.role !== role)
            throw new APIError("CONFLICT");
          const session = await internalAdapter.createSession(
            id,
            true,
            {
              expiresAt: DateTime.toDate(DateTime.add(now, { minutes: 30 })),
            },
            true,
          );
          await setSessionCookie(ctx, { session, user }, true);
          ctx.setHeader("cache-control", "private, no-store");
          return ctx.json({ id });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
