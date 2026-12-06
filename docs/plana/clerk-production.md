# Move Plana's sign-in to a Clerk production instance

Plana signs in through one Clerk application. Each customer is one Clerk organization in it, and the organization id (`org_…`) is the policy Worker's `orgId`. Sign-up is invite-only.

Plana reuses the production instance of the Clerk app **Plana T3 Connect Test**. It already owns `planasolutions.ai` (Frontend API `clerk.planasolutions.ai`, account portal `accounts.planasolutions.ai`), its DNS records are in Cloudflare as DNS only, and its certificates are issued. `dashboard.planasolutions.ai` is a subdomain, so the hosted web app keeps sign-in on (`hasCloudPublicConfig` in `apps/web/src/cloud/publicConfig.ts`). The development instance `flying-lab-2494` belongs to a different app, **Genova-Pilot**.

Users, organizations, sign-in provider credentials and webhooks do not carry over from development. Every user must be invited again, and nobody keeps a password.

Instance settings live in the repo:

- [`infra/plana/clerk/instance-config.json`](../../infra/plana/clerk/instance-config.json): invite-only sign-up, organizations on, organization slugs on.
- [`infra/plana/scripts/clerk-setup.ts`](../../infra/plana/scripts/clerk-setup.ts): applies that file, then creates or updates the `t3-relay` JWT template (`aud`, `org_id`, `org_role`), the CLI OAuth application (public, PKCE, device grant) and customer organizations. It uses the official Clerk CLI and writes nothing without `--apply`. Re-running it only changes what differs.

## Founder does in the Clerk dashboard

1. Enter your own Google and Microsoft OAuth credentials if you want those sign-ins. The production instance only has GitHub today, and development used Clerk's shared credentials, which production does not have.
2. Check your Clerk plan covers invite-only mode and organizations on production.
3. Under **Webhooks**, add the relay's `user.deleted` endpoint and store its signing secret as `CLERK_WEBHOOK_SIGNING_SECRET`.
4. Under **Organizations → Settings**, decide whether members may create their own organizations, and whether users must pick an organization at sign-in (currently on).
5. Optionally rename the app from "Plana T3 Connect Test".
6. To let an agent use account mode, run `npx clerk@4.6.0 auth login` or store a Platform API key as `CLERK_PLATFORM_API_KEY`. Without either, the setup script runs from the instance secret key, which cannot set the sign-up mode; check it stays **Invite only**.

## Agent runs from the repo

Run these from `infra/plana`. Load `CLERK_SECRET_KEY` from Infisical into the environment; never put it on the command line, in chat or in a file in the repo.

1. Dry run, then apply:

   ```sh
   export CLERK_CLI_OAUTH_APP_NAME="Plana T3 Connect CLI"
   node scripts/clerk-setup.ts --customer genova=Genova
   node scripts/clerk-setup.ts --customer genova=Genova --apply
   ```

   It prints `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=…` and each customer organization id.

2. Invite each customer admin to their organization with the admin role, then check in a private window that the invite works:

   ```sh
   npx clerk@4.6.0 api -X POST /organizations/<org id>/invitations \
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

   Policies stored under an old org id such as `plana` do not follow. Re-publish them from the admin page under the new `org_…` id, and point each server's `T3CODE_POLICY_URL` at that id.

4. Deploy, in this order: the relay, the policy Worker (`alchemy deploy --stage prod` in `infra/plana`), the sandbox wake Worker (`alchemy deploy sandboxWake.run.ts --stage prod`), then the web app. The web app is the Cloudflare static-assets Worker `plana-dashboard-web` on `dashboard.planasolutions.ai`; build `apps/web` with the `VITE_` values above and deploy the build with `wrangler`. Rebuild the sandbox image and the desktop and mobile apps, since they embed the publishable key. Existing sandboxes keep the old key until they are recreated.

5. Check: sign in on the web app, open **Settings → Organization**, pick the customer organization and load it. A member without the admin role gets `Forbidden`.

## How the admin page signs in

The page asks Clerk for a `t3-relay` token for the picked organization and sends it as the bearer. The policy Worker verifies it like the relay does, then requires `org_role` to be `org:admin` and `org_id` to equal the organization in the URL. The static read tokens stay for servers that poll their policy.
