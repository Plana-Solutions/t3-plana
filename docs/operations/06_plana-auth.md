# Plana: sign-in and the organization admin

Plana signs in through BetterAuth, which runs in the policy Worker (`infra/plana`). Sign-up is off: people exist only because an organization admin invited them. Desktop, mobile and the manual `t3 connect` CLI login still use upstream's [Clerk setup](./02_connect-setup.md#clerk-setup); Plana doesn't configure it.

## Terms

- Each [Plana organization](../internals/00_glossary.md#plana) corresponds to one BetterAuth organization. Its `orgId` scopes managed policy and shared Executor access.
- **Sandbox**: one persistent Daytona container per user, which hosts their own T3 Code environment.
- **Company policy**: upstream's managed policy document, served per organization. It sets defaults, locks settings, pins provider environment and arguments, sets branding, and hides named UI areas.
- **Executor**: Plana's self-hosted MCP gateway, which gives sandboxes the organization's apps and scoped integrations.

## How it fits together

- **Where it lives.** The policy Worker serves `/api/plana-auth/*` on `dashboard.planasolutions.ai`, the web app's host, so the session cookie is first-party. That route must win over the `plana-dashboard-web` custom domain on the same host.
- **Data.** Users, sessions and organizations are in the `PlanaAuthDb` D1 database, created with `jurisdiction: "eu"`. The deploy creates BetterAuth's tables. Changing the jurisdiction replaces the database and loses every account.
- **Signing secret.** Alchemy provisions BetterAuth's secret on the first deploy and keeps it. Rotating it signs everyone out.
- **Tokens.** The web app gets an EdDSA token from `/api/plana-auth/token` carrying `org_id` and `org_role`. The relay and the policy API verify it against `/api/plana-auth/jwks`. Owners and admins manage their organization's policy and members.
- **Relay.** The relay asks the policy Worker for a user's current organizations (`GET /v1/internal/users/:userId/organizations`, authenticated with `PLANA_POLICY_SIGNING_KEY` over the `PlanaPolicyApi` service binding), so a removed member's sandbox stops getting the policy. The policy Worker tells the relay at `/v1/webhooks/plana` when an invite adds someone to an organization (the relay then makes and links their sandbox before first launch) and when a user is deleted.

## Configuration

Secrets are in Infisical project `plana-policy-d-yib`, per stage.

| Deployable                    | Where                           | Keys                                                                                                                                                                                                                                                                    |
| ----------------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Policy Worker (`infra/plana`) | folder `/`                      | `PLANA_AUTH_BASE_URL` (`https://dashboard.planasolutions.ai`), `PLANA_AUTH_AUDIENCE`, `BETTER_AUTH_API_KEY` (sends mail), `PLANA_RELAY_URL`, `PLANA_ACCOUNT_WEBHOOK_SECRET`, `PLANA_AUTH_SETUP_TOKEN`, `PLANA_EXECUTOR_BOT_TOKENS`, `PLANA_EXECUTOR_MCP_URL` (optional) |
| Relay (`infra/relay`)         | GitHub environment, or `/relay` | `PLANA_AUTH_ISSUER` (same origin as `PLANA_AUTH_BASE_URL`), `PLANA_AUTH_AUDIENCE` (same value), `RELAY_POLICY_STACK` (`PlanaPolicy`, used for service-binding JWKS + policy proxy; or explicit `PLANA_AUTH_JWKS_URL`), `PLANA_ACCOUNT_WEBHOOK_SECRET` (same value)      |
| Web build (`apps/web`)        | build environment               | `VITE_PLANA_AUTH_URL` (same origin), `VITE_PLANA_POLICY_URL`                                                                                                                                                                                                            |

`PLANA_AUTH_AUDIENCE` must match on the Worker and the relay, or the relay rejects every token. `PLANA_ACCOUNT_WEBHOOK_SECRET` is a Standard Webhooks key (`whsec_` plus base64). Without it, or without `PLANA_RELAY_URL`, a new member gets their sandbox when the app first asks for it. Never set `VITE_HTTP_URL` or `VITE_WS_URL`.

Once this is live, nothing reads these Clerk values, so delete them: `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `CLERK_PUBLISHABLE_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (`/` and `/relay`), `CLERK_SECRET_KEY` in `/`, every `T3CODE_CLERK_*` (`/`, `/relay`, `/sandbox-wake`), and the whole `/clerk-prod-staging` folder. The relay's optional `CLERK_SECRET_KEY` stays only if T3 Chat linking is in use.

## Deploy order

1. The policy Worker: `alchemy deploy --stage prod` in `infra/plana`. This creates the auth database, its tables and the `/api/plana-auth/*` route.
2. The relay (`alchemy deploy --stage prod` in `infra/relay`, with `RELAY_POLICY_STACK=PlanaPolicy` so JWKS and policy lookups go over the `PlanaPolicyApi` service binding).
3. The sandbox wake Worker: `alchemy deploy sandboxWake.run.ts --stage prod` in `infra/plana`.
4. Verify a BetterAuth token against both the prod policy Worker and the prod relay's sandbox path, then promote the staged web build via `Deploy Web` (`workflow_dispatch` with `promote_betterauth: true`) and set repo variable `PLANA_AUTH_PROD_READY=true` to re-enable automatic `main` web promotion.

> Note: self-service `/delete-user` is disabled; account deletions currently go through internal `PlanaAuth.deleteUser`, which requires relay acceptance of `user.deleted` before touching D1 rows.

## Executor access for members

Members' agents reach Executor through one connection per organization. The policy Worker writes it, locked, into the policy a sandbox reads, so members cannot change or remove it. Maintainers keep their own Executor sign-in and never receive this connection: owners and admins read the stored policy without it.

`PLANA_EXECUTOR_BOT_TOKENS` is a JSON object from organization id to that organization's bot token: `{"<orgId>": "<token>"}`. The Worker places a token only in the policy of its own organization, and only for a caller whose token names that organization. An organization without an entry gets no Executor connection. There is no shared token and nothing falls back to one; the old `T3CODE_WORKSPACE_MCP_TOKEN` and `PLANA_EXECUTOR_ORG_ID` are no longer read. The static `PLANA_POLICY_READ_TOKEN` reads every organization, so it never receives a bot token.

What a bot can reach is decided in Executor, not in T3. Per organization, provision once:

1. Make the organization's bot a plain `member` of the Executor organization, in a group of that organization only.
2. Share each of the organization's apps with that group only (**App access → Selected groups**), never with everyone.
3. Share the built-in **Executor** app, which holds app installation and every other management tool, with the maintainers' group only. The bot is then not an audience of it, so the management tools are not callable by it. A bot that merely has no account linked to the Executor app would get a 409 for them, which is a missing setup step, not a limit.
4. Create a personal access token for the bot pinned to the Executor organization and store it under that organization's id in `PLANA_EXECUTOR_BOT_TOKENS`.

Executor's scoped connections (`/mcp?connection=<id>`) are the native way to limit an agent to chosen apps and leave out the Executor app, but a connection belongs to the one user who creates it and works only through that user's OAuth sign-in. Executor refuses personal access tokens on a connection URL, and exposes no MCP tool or API-key route to create one (creating needs the owner's browser session). A single connection therefore cannot be shared by an organization's members, and the Worker cannot hand one out, so use scoped connections for a maintainer's own narrow agents. A bot token is limited by Executor's audiences, not by a policy of its own: it acts with the bot's `member` rights, which let a member create apps through Executor's API, so a sandbox that can read its own settings could use the token that way. Closing that needs Executor to offer a limit that applies to a token, or a connection a bot's token can use.

## Create a customer

Run from `infra/plana` with `PLANA_AUTH_BASE_URL` and `PLANA_AUTH_SETUP_TOKEN` exported from Infisical. Never put them on a command line or in a file in the repo.

```sh
node scripts/auth-setup.ts --customer genova=Genova --admin admin@example.com
node scripts/auth-setup.ts --customer genova=Genova --admin admin@example.com --apply
```

The script calls the deployed Worker, which writes the database and sends the mail. The first run is a dry run. `--apply` creates the organization, prints its id, and emails the admin an invitation to set a password; the first admin becomes the owner. Re-running changes nothing that exists and doesn't re-invite someone who has a password. Admins invite the rest of their organization from **Settings → Organization**.

## Cutover from Clerk

Nothing carries over from Clerk: everyone is invited again and sets a new password. Policies stored under a Clerk `org_…` id aren't found under the new organization id; re-publish each from the policy editor. Sandboxes were linked to Clerk user ids, so each user gets a new sandbox.

## Editing the company policy

**Edit company policy** at the top of Settings shows for owners and admins. It sends the signed-in user's Plana token to the policy service, which takes the organization from the token and refuses members and other organizations. The web build needs `VITE_PLANA_POLICY_URL`: `https://policy.planasolutions.ai` in production, or the `plana-policy-api-dev` workers.dev address for dev. The policy service answers any origin, because every route needs a bearer token, and desktop strips its `Origin` on remote requests.

## The starting policy

The policy service creates a new organization's policy from [`packages/shared/src/planaStartingPolicy.ts`](../../packages/shared/src/planaStartingPolicy.ts) the first time it is read. It is Plana's look as ordinary policy entries: the name and logo, the hidden surfaces, `defaultTheme` locked to the published `plana` theme, and client defaults such as Swedish and one-line sidebar rows. An admin changes or removes them under **Edit company policy** like any other entry. A web build with `VITE_PLANA_POLICY_URL` shows the same policy before anyone signs in, until the organization's own policy arrives.

## Check

Open the invitation in a private window, set a password, and sign in on `dashboard.planasolutions.ai`. **Settings → Organization** lists the members. A member gets `Forbidden` when publishing a policy. `https://dashboard.planasolutions.ai/api/plana-auth/jwks` returns a key set.
