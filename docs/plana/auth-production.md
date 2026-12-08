# Plana production sign-in

Plana signs in through BetterAuth, which runs in the policy Worker. Sign-up is disabled: people exist only because an admin invited them. Each customer is one organization, and its id is the policy Worker's `orgId`.

- **Where it lives.** The policy Worker serves `/api/auth/*` on `dashboard.planasolutions.ai`, the same host as the web app, so the session cookie is first-party. Its JWKS is at `/api/auth/jwks`.
- **Data.** Users, sessions and organizations are in the policy database, EU Postgres on PlanetScale (`eu-central`).
- **Tables.** The deploy creates them through a separate DDL role (the migration role). The Worker itself connects with the runtime role.
- **Signing secret.** The Worker's BetterAuth secret is provisioned by Alchemy on the first deploy and then kept. Do not rotate or delete it casually: that signs every user out and invalidates every token already issued.
- **Tokens.** The web app gets an EdDSA token from `/api/auth/token`. The relay and the policy API verify it against the JWKS and read `org_id` and `org_role` from it. Owners and admins manage a policy; members read it.

## Configuration

Everything is in Infisical project `plana-policy`, environment `prod`.

| Deployable                    | Where                                                  | Keys                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Policy Worker (`infra/plana`) | folder `/`                                             | `PLANA_AUTH_BASE_URL` (`https://dashboard.planasolutions.ai`), `PLANA_AUTH_AUDIENCE`, `BETTER_AUTH_API_KEY` (Better Auth Infra, sends mail) |
| Relay (`infra/relay`)         | GitHub `production` environment variables, or `/relay` | `PLANA_AUTH_ISSUER` (the same origin as `PLANA_AUTH_BASE_URL`), `PLANA_AUTH_AUDIENCE` (the same value as the Worker's)                      |
| Web build (`apps/web`)        | build environment                                      | `VITE_PLANA_AUTH_URL` (the same origin), `VITE_T3CODE_RELAY_URL`                                                                            |

`PLANA_AUTH_AUDIENCE` must be identical on the Worker and the relay, or the relay rejects every token. Never set `VITE_HTTP_URL` or `VITE_WS_URL`.

Delete the old Clerk values from `/`, `/relay` and the `/clerk-prod-staging` folder: every `CLERK_*` and `VITE_CLERK_*` key, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID` and `PLANA_POLICY_ADMIN_TOKEN`. The relay's optional `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY` stay only if the manual `t3 connect` CLI login or T3 Chat linking is still in use.

## Deploy order

1. The relay (the `Deploy relay` workflow, or `vp run --filter t3code-relay deploy --stage prod`).
2. The policy Worker: `alchemy deploy --stage prod` in `infra/plana`. This creates the auth tables and the `dashboard.planasolutions.ai/api/auth/*` route.
3. The sandbox wake Worker: `alchemy deploy sandboxWake.run.ts --stage prod` in `infra/plana`.
4. The web app: the Cloudflare static-assets Worker `plana-dashboard-web` on `dashboard.planasolutions.ai`. Build `apps/web` with the `VITE_` values above and deploy the build with `wrangler`.

## Create a customer

Run from `infra/plana`. The script reads the auth database directly, so it needs a read/write PlanetScale role of the policy database as `PLANA_AUTH_DATABASE_URL`, plus `PLANA_AUTH_BASE_URL` and `PLANA_AUTH_AUDIENCE` from the table above. `--apply` also needs `BETTER_AUTH_API_KEY`. Never put these on a command line or in a file in the repo.

```sh
node scripts/auth-setup.ts --customer genova=Genova --admin admin@example.com
node scripts/auth-setup.ts --customer genova=Genova --admin admin@example.com --apply
```

The first run is a dry run. `--apply` creates the organization, prints its id, and emails the admin an invitation to set a password; the admin becomes the owner. Re-running changes nothing that already exists, and does not re-invite someone who has a password. Admins invite the rest of their organization from **Settings → Organization** on the web app.

The organization id it prints is the policy `orgId`. `PLANA_SANDBOX_ORG_ID` on the sandbox wake Worker is one value for every sandbox, so it fits one customer; set it to that id.

## Cutover from Clerk

Nothing carries over from Clerk: every user is invited again and sets a new password.

1. Create each customer with `auth-setup.ts` as above.
2. Policies stored under a Clerk `org_…` id (or an older id such as `plana`) are not found under the new organization id. Re-publish each one from the admin page under the new id, and point each server's `T3CODE_POLICY_URL` at `https://policy.planasolutions.ai/v1/orgs/<organization id>/policy`. The policy Worker has no `workers.dev` address in production.
3. Rebuild the sandbox image and the desktop and mobile apps. Existing sandboxes keep their old configuration until they are recreated.

## Check

Open the invitation email in a private window and set a password, then sign in on `dashboard.planasolutions.ai`. In **Settings → Organization** the members list loads. A member without the admin role gets `Forbidden` when publishing a policy. `https://dashboard.planasolutions.ai/api/auth/jwks` returns a key set.
