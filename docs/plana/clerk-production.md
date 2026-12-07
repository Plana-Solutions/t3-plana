# Move Plana's sign-in to a Clerk production instance

Plana signs in through one Clerk application. Each customer is one Clerk organization in it, and the organization id (`org_…`) is the policy Worker's `orgId`. Sign-up is invite-only.

Plana uses the production instance of the Clerk app **Genova-Pilot** (`app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT`). Its development instance is `flying-lab-2494`. The production domain is `dashboard.planasolutions.ai`: Frontend API `clerk.dashboard.planasolutions.ai`, account portal `accounts.dashboard.planasolutions.ai`. Its five CNAME records are in Cloudflare as DNS only. Do not add the `_dmarc.dashboard` TXT record Clerk suggests, because the parent `planasolutions.ai` policy (`p=quarantine`) already covers the subdomain and is stricter. The Clerk app **Plana T3 Connect Test** belongs to T3 Cloud, not Plana. Leave it alone.

Users, organizations, sign-in provider credentials and webhooks do not carry over from development. Every user must be invited again, and nobody keeps a password.

Instance settings live in the repo:

- [`infra/plana/clerk/instance-config.json`](../../infra/plana/clerk/instance-config.json): invite-only sign-up, email sign-in only (Google and Microsoft off), organizations on, organization slugs on, up to 20 members per organization (the most the Hobby plan allows without the B2B add-on).
- [`infra/plana/scripts/clerk-setup.ts`](../../infra/plana/scripts/clerk-setup.ts): applies that file, then creates or updates the `t3-relay` JWT template (`aud`, `org_id`, `org_role`), the CLI OAuth application (public, PKCE, device grant) and customer organizations. It uses the official Clerk CLI and writes nothing without `--apply`. Re-running it only changes what differs.

The Hobby plan covers invite-only sign-up and organizations, but not the email allowlist. Clerk refuses to deploy an app whose development instance has the allowlist on, so leave it off in development too.

## Dashboard settings that are not in the config file

- Under **Organizations → Settings**, **Allow user-created organizations** is off, so only Plana creates customer organizations.
- Under **Webhooks**, one endpoint at `https://relay.planasolutions.ai/v1/webhooks/clerk` receives Clerk events; the relay acts on `user.deleted`. It exists in production, and its signing secret is staged as `CLERK_WEBHOOK_SIGNING_SECRET`. Without a dashboard login, `npx clerk@4.6.0 api --app <app> --instance prod -X POST /webhooks/svix_url` opens the webhook portal.

## Agent runs from the repo

Run these from `infra/plana` after `npx clerk@4.6.0 auth login` with the Plana Clerk account. The account mode reads no secret from the environment. Without a login, export the instance's `CLERK_SECRET_KEY` from Infisical instead, and never put it on the command line, in chat or in a file in the repo.

1. Dry run, then apply:

   ```sh
   export CLERK_APP_ID=app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT CLERK_INSTANCE=prod
   node scripts/clerk-setup.ts --customer genova=Genova
   node scripts/clerk-setup.ts --customer genova=Genova --apply
   ```

   It prints `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=…` and each customer organization id.

2. Invite each customer admin to their organization with the admin role, then check in a private window that the invite works:

   ```sh
   npx clerk@4.6.0 api --app app_3MxhcvQyHjLDKrKGqZ8tpjU6sJT --instance prod -X POST /organizations/<org id>/invitations \
     -d '{"email_address":"<email>","inviter_user_id":"<your user id>","role":"org:admin"}' --yes
   ```

3. Copy the staged values into the live paths. All new values are in Infisical project `plana-policy`, env `prod`, folder `/clerk-prod-staging`.

   | Live path (`plana-policy`, `prod`) | Read by                 | Keys to copy                                                                                                                                                     |
   | ---------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `/relay`                           | the relay deploy        | `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, plus `CLERK_WEBHOOK_SIGNING_SECRET` |
   | `/sandbox-wake`                    | the sandbox wake Worker | `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE`, `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`, `PLANA_SANDBOX_ORG_ID`                                          |
   | `/`                                | the policy Worker       | `CLERK_SECRET_KEY`, `CLERK_JWT_AUDIENCE`; delete `PLANA_POLICY_ADMIN_TOKEN`, nothing reads it now                                                                |
   | none                               | the web build           | `VITE_CLERK_PUBLISHABLE_KEY`, `VITE_CLERK_JWT_TEMPLATE`, `VITE_CLERK_CLI_OAUTH_CLIENT_ID`, `VITE_T3CODE_RELAY_URL`                                               |

   `PLANA_SANDBOX_ORG_ID` is one value for every sandbox, so it fits one customer. A second customer needs the org id taken from the signed-in user instead.

   Policies stored under an old org id such as `plana` do not follow. Re-publish them from the admin page under the new `org_…` id, and point each server's `T3CODE_POLICY_URL` at `https://policy.planasolutions.ai/v1/orgs/<org_…>/policy`. The policy Worker has no `workers.dev` address in production.

4. Deploy, in this order: the relay, the policy Worker (`alchemy deploy --stage prod` in `infra/plana`), the sandbox wake Worker (`alchemy deploy sandboxWake.run.ts --stage prod`), then the web app. The web app is the Cloudflare static-assets Worker `plana-dashboard-web` on `dashboard.planasolutions.ai`; build `apps/web` with the `VITE_` values above and deploy the build with `wrangler`. Rebuild the sandbox image and the desktop and mobile apps, since they embed the publishable key. Existing sandboxes keep the old key until they are recreated.

5. Check: sign in on the web app, open **Settings → Organization**, pick the customer organization and load it. A member without the admin role gets `Forbidden`.

## How the admin page signs in

The page asks Clerk for a `t3-relay` token for the picked organization and sends it as the bearer. The policy Worker verifies it like the relay does, then requires `org_role` to be `org:admin` and `org_id` to equal the organization in the URL. The static read tokens stay for servers that poll their policy.
