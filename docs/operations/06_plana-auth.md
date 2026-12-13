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

| Deployable                    | Where                           | Keys                                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Policy Worker (`infra/plana`) | folder `/`                      | `PLANA_AUTH_BASE_URL` (`https://dashboard.planasolutions.ai`), `PLANA_AUTH_AUDIENCE`, `BETTER_AUTH_API_KEY` (sends mail), `PLANA_RELAY_URL`, `PLANA_ACCOUNT_WEBHOOK_SECRET`, `PLANA_AUTH_SETUP_TOKEN`, `PLANA_EXECUTOR_CONNECTIONS`, `PLANA_EXECUTOR_MCP_URL` (optional) |
| Relay (`infra/relay`)         | GitHub environment, or `/relay` | `PLANA_AUTH_ISSUER` (same origin as `PLANA_AUTH_BASE_URL`), `PLANA_AUTH_AUDIENCE` (same value), `RELAY_POLICY_STACK` (`PlanaPolicy`, used for service-binding JWKS + policy proxy; or explicit `PLANA_AUTH_JWKS_URL`), `PLANA_ACCOUNT_WEBHOOK_SECRET` (same value)       |
| Web build (`apps/web`)        | build environment               | `VITE_PLANA_AUTH_URL` (same origin), `VITE_PLANA_POLICY_URL`                                                                                                                                                                                                             |

`PLANA_AUTH_AUDIENCE` must match on the Worker and the relay, or the relay rejects every token. `PLANA_ACCOUNT_WEBHOOK_SECRET` is a Standard Webhooks key (`whsec_` plus base64). Without it, or without `PLANA_RELAY_URL`, a new member gets their sandbox when the app first asks for it. Never set `VITE_HTTP_URL` or `VITE_WS_URL`.

Once this is live, nothing reads these Clerk values, so delete them: `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `CLERK_PUBLISHABLE_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (`/` and `/relay`), `CLERK_SECRET_KEY` in `/`, every `T3CODE_CLERK_*` (`/`, `/relay`, `/sandbox-wake`), and the whole `/clerk-prod-staging` folder. The relay's optional `CLERK_SECRET_KEY` stays only if T3 Chat linking is in use.

## Deploy order

1. Run `node infra/plana/scripts/pack-sandbox-t3.ts` from the repository root. In `infra/plana`, deploy Sandbox Wake with `alchemy deploy sandboxWake.run.ts --stage prod`. This creates the sandbox backup bucket the policy Worker binds.
2. Deploy the policy Worker with `alchemy deploy --stage prod` in `infra/plana`. This creates the auth database, its tables and the `/api/plana-auth/*` route.
3. Deploy the relay with `alchemy deploy --stage prod` in `infra/relay`, with `RELAY_POLICY_STACK=PlanaPolicy` so JWKS and policy lookups use the `PlanaPolicyApi` service binding.
4. Verify a BetterAuth token against both the prod policy Worker and the prod relay's sandbox path, then promote the staged web build via `Deploy Web` (`workflow_dispatch` with `promote_betterauth: true`) and set repo variable `PLANA_AUTH_PROD_READY=true` to re-enable automatic `main` web promotion.

> Note: self-service `/delete-user` is disabled; account deletions currently go through internal `PlanaAuth.deleteUser`, which requires relay acceptance of `user.deleted` before touching D1 rows.

## Sandbox display name

Sandbox Wake sets `T3CODE_ENVIRONMENT_LABEL=Plana` when it creates a Daytona sandbox. T3 uses this as the machine name when the effective `environmentName` is empty. The image stays generic. Resuming an older sandbox keeps its original environment variables.

A locked company `environmentName` wins. Otherwise a saved name takes precedence over an unlocked company default, including defaults set after the rename. Check **Edit company policy** first. The CLI shows the local name or machine fallback, so verify the effective name in the connected client too.

Inside the target sandbox, check that `T3CODE_HOME` points to its `/var/lib/t3/<environment-id>` directory. Run `t3 environment name --base-dir "$T3CODE_HOME"` to inspect the name. If an older sandbox still shows the raw hostname and has no custom or company name, run `t3 environment name "Plana" --base-dir "$T3CODE_HOME"` once. This preserves the environment ID, disk and chats.

Use `t3 environment name --reset --base-dir "$T3CODE_HOME"` to remove the saved name and follow company defaults again. Without a company name, reset reveals the original hostname on older sandboxes and `Plana` on newly provisioned ones.

## Executor access for members

Set `PLANA_EXECUTOR_CONNECTIONS` in Infisical to a JSON object mapping each Plana organization ID to its own Executor connection ID. For example, `{"acme":"conn_acme"}`. The policy Worker locks the scoped URL for that organization's sandboxes. It supplies no credentials. Unmapped organizations, the cross-organization read token and admin policy reads receive no overlay for Executor.

1. Give each organization a dedicated Executor bot in its own group. Share only the organization's apps with the group. Reserve management access for maintainers.
2. As that bot, create a [scoped connection](https://executor.sh/docs/mcp/scoped-connections) with just the required apps, accounts, tools and events. Exclude the built-in Executor management app. Use its connection ID in the map.
3. The policy enables the MCP gateway for mapped organizations. In each sandbox, open `/settings/tools` and sign in to Executor through OAuth as the owning bot. Confirm the selected connection before granting access. T3 stores and refreshes the grant for that exact URL. Keep the bot's browser session outside the sandbox. Never put a personal token into member settings.
4. Verify the granted apps work and management tools and other companies' apps are inaccessible. Revoke previous unscoped grants and remove legacy token settings before rollout.

When a member leaves, remove their Plana membership, stop their sandbox and revoke its OAuth grant in Executor. If individual grants cannot be identified, revoke the bot connection and reauthorize the remaining sandboxes. Removing Plana membership alone does not revoke existing Executor credentials.

## Company file storage

Use the same stage throughout (`dev`, `staging` or `prod`). In the Plana policy project in Infisical, create the private `/executor-files` folder. Give the deploy identity permission to manage secrets there and provision R2 buckets and account API tokens in Cloudflare. Keep this folder out of sandbox environments.

1. Add the Better Auth organization ID to the JSON array `PLANA_FILE_ORGS` at the environment root. Keep existing entries. From `infra/plana`, run `alchemy deploy --stage dev --include 'CompanySettings*'` for dev, substituting the target stage as appropriate. This provisions a protected EU bucket and one bucket-only reader per company before switching the Worker.
2. For migrations, pause writes and copy only `orgs/<orgId>/` from the retained shared bucket into the same prefix in the new bucket. Compare keys and bytes. Reconcile any late writes from previously issued grants before resuming work. Preserve the old objects until verification is complete.
3. Deploy Plana Policy for that stage. For initial imports, use [the seed command](../../infra/plana/scripts/seed-project-files.ts) with the organization ID. It resolves the matching bucket from Infisical.
4. As an app manager, open Settings on the company's Executor app copy. Enter the five fields from `/executor-files/R2_<ID>`, where `<ID>` is the first 24 hexadecimal characters of SHA-256 of the exact organization ID, uppercased. Keep both key fields secret. Repeat after key rotation. Verify the app can download a file written through Daytona and that another company's reader cannot read it.

Removing a membership blocks new policy reads and file grants. Already issued R2 credentials can remain valid for up to an hour. Follow the Executor revocation steps above separately.

## Sandbox files

New sandboxes mount the organization's R2 `files/` and `projects/` under `/mnt/plana` for reading. Wait for `mountpoint -q /mnt/plana/outputs` before saving organization-wide results there. When storage is unavailable, the path rejects writes. If a previous image left local files there, boot moves them to a private `/mnt/plana/.local-recovery-*/outputs` directory and logs the location. Review those files before copying them into company storage. A sandbox created before this change needs the new image and its own files endpoint and signed token. Never copy those credentials from another sandbox.

For project results, resolve the project's folder through its Executor app. Run `plana-sandbox-files --project <slug>` in the sandbox while working on that project. Wait for `mountpoint -q /mnt/plana/project-outputs/<slug>` to succeed before writing there. This mount grants writes only to `projects/<slug>/outputs/`. Stop the command with SIGTERM after closing the files. The read-only project tree shows the same objects once its directory cache refreshes.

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
