import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import { getJwtToken, type JwtOptions } from "better-auth/plugins/jwt";
import type { BetterAuthPlugin } from "better-auth";

const scopePattern = /^[a-f0-9]{32}$/;
export function worktreeIdentity(userId: string) {
  const match = /^wt-([a-f0-9]{32})-([A-Za-z0-9_-]+)$/.exec(userId);
  return match ? { scope: match[1]!, account: match[2]! } : undefined;
}

// Both Better Auth token paths must identify the same relay account. Never change the
// stored session or the account used by Better Auth's organization adapter.
export const worktreeAuth = (options: JwtOptions) =>
  ({
    id: "plana-worktree",
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === "/get-session" || ctx.path === "/token",
          handler: createAuthMiddleware(async (ctx) => {
            const scope = ctx.headers?.get("x-plana-worktree");
            const session = ctx.context.session;
            const agent =
              session && /^agent-([a-f0-9]{32})-(?:admin|member)$/.exec(session.user.id);
            // The preceding JWT plugin sets an unscoped token even on a later hook's refusal.
            if (scope != null || agent) ctx.context.responseHeaders?.delete("set-auth-jwt");
            if (agent && agent[1] !== scope) throw new APIError("FORBIDDEN");
            if (scope == null) return;
            if (!scopePattern.test(scope)) throw new APIError("BAD_REQUEST");
            ctx.setHeader("x-plana-worktree", scope);
            ctx.setHeader("cache-control", "private, no-store");
            const result: unknown = ctx.context.returned;
            if (!session || !result || typeof result !== "object" || isAPIError(result)) return;
            const id = `wt-${scope}-${session.user.id}`;
            if (!worktreeIdentity(id)) throw new APIError("BAD_REQUEST");
            ctx.setHeader("x-plana-worktree-subject", id);
            const token = await getJwtToken(ctx, {
              ...options,
              jwt: { ...options.jwt, getSubject: () => id },
            });
            if (ctx.path === "/token") return ctx.json({ token });
            ctx.setHeader("set-auth-jwt", token);
            return ctx.json({
              ...result,
              user: { ...session.user, id },
              session: { ...session.session, userId: id },
            });
          }),
        },
      ],
    },
  }) satisfies BetterAuthPlugin;
