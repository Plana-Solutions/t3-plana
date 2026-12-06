# Move Plana's sign-in to a Clerk production instance

Plana signs in through one Clerk application. Each customer is one Clerk organization in it, and the organization id (`org_…`) is the policy Worker's `orgId`. Sign-up is invite-only.

The production instance starts empty. Users, organizations, sign-in provider credentials and webhooks do not carry over from development. Every user must be invited again, and nobody keeps a password.

Instance settings live in the repo:

- [`infra/plana/clerk/instance-config.json`](../../infra/plana/clerk/instance-config.json): invite-only sign-up and organizations on, applied with `clerk config patch`.
- [`infra/plana/scripts/clerk-setup.ts`](../../infra/plana/scripts/clerk-setup.ts): applies that file, then creates or updates the `t3-relay` JWT template (`aud`, `org_id`, `org_role`), the CLI OAuth application (public, PKCE, device grant) and customer organizations. It uses the official Clerk CLI and writes nothing without `--apply`.

## Founder does in the Clerk dashboard and DNS

1. Pick the production domain. The hosted web app must be served from that domain or a subdomain of it over https, or the web app turns sign-in off (`hasCloudPublicConfig` in `apps/web/src/cloud/publicConfig.ts`).
2. Create the production instance. Either use **Create production instance** in the dashboard, or run `npx clerk@4.6.0 deploy --domain <domain>` in a terminal and follow it.
3. Add the DNS records Clerk lists. In Cloudflare they must be **DNS only**, not proxied. Wait for **Deploy certificates** to finish; DNS can take up to 48 hours. `npx clerk@4.6.0 deploy status --wait` reports progress.
4. Enter your own OAuth client id and secret for each social sign-in provider you keep. Development used Clerk's shared credentials, which production does not have.
5. Check your Clerk plan covers invite-only mode and organizations on production. The pricing page does not say so for invite-only.
6. Under **Native applications**, redo the desktop and Android redirect allowlists from [Connect setup](../operations/02_connect-setup.md).
7. Under **Webhooks**, add the `user.deleted` endpoint for the relay and copy its signing secret.
8. Give the agent a way to run the Clerk CLI against the app: run `npx clerk@4.6.0 auth login` on the machine that runs step 1 below, or create a Platform API key and store it as `CLERK_PLATFORM_API_KEY` in your secret store. Tell the agent the application id (`app_…`).
9. Under **Organizations → Settings**, decide whether members may create their own organizations. Plana assumes only you create them. Run `clerk config schema --keys organization_settings` to see if this setting has a config key; if it does, add it to `instance-config.json`.

## Agent runs from the repo

Run these from `infra/plana` with `CLERK_APP_ID=app_…` and `CLERK_INSTANCE=prod`. No secret goes into the repo or the command line.

1. Dry run, then apply the instance settings:

   ```sh
   node scripts/clerk-setup.ts --customer genova=Genova
   node scripts/clerk-setup.ts --customer genova=Genova --apply
   ```

   It prints `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID=…` and each customer organization id. Re-running it is safe; it only changes what differs.

2. Invite each customer admin to their organization with the admin role:

   ```sh
   npx clerk@4.6.0 api /organizations/<org id>/invitations --app $CLERK_APP_ID --instance prod \
     -d '{"email_address":"<email>","role":"org:admin"}'
   ```

   Check in a private window that the invited user can sign up, since the instance is invite-only.

3. Swap these values. Get the new keys with `npx clerk@4.6.0 env pull --print --app $CLERK_APP_ID --instance prod`; never paste them into chat or a file in the repo.

   | Where                                                    | Key                                                                                                     | New value                    |
   | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------- |
   | Infisical `plana-policy-d-yib`, `prod`, `/`              | `CLERK_SECRET_KEY`                                                                                      | production `sk_live_…`       |
   | same                                                     | `CLERK_JWT_AUDIENCE`                                                                                    | `t3-code-relay`              |
   | same                                                     | `PLANA_POLICY_ADMIN_TOKEN`                                                                              | delete; nothing reads it now |
   | Infisical `plana-policy-d-yib`, `prod`, `/sandbox-wake`  | `T3CODE_CLERK_PUBLISHABLE_KEY`                                                                          | production `pk_live_…`       |
   | same                                                     | `T3CODE_CLERK_JWT_TEMPLATE`                                                                             | `t3-relay`                   |
   | same                                                     | `T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`                                                                      | the id from step 1           |
   | same                                                     | `PLANA_SANDBOX_ORG_ID`                                                                                  | the customer's `org_…` id    |
   | Relay secrets (wherever Plana's relay deploy reads them) | `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, `CLERK_WEBHOOK_SIGNING_SECRET`, and `CLERK_JWT_KEY` if set | production values            |
   | Web build env                                            | `VITE_CLERK_PUBLISHABLE_KEY`, `VITE_CLERK_JWT_TEMPLATE`, `VITE_CLERK_CLI_OAUTH_CLIENT_ID`               | production values            |

   `PLANA_SANDBOX_ORG_ID` is one value for every sandbox, so it fits one customer. A second customer needs the org id taken from the signed-in user instead.

   Policies stored under an old org id such as `plana` do not follow. Re-publish them from the admin page under the new `org_…` id, and point each server's `T3CODE_POLICY_URL` at that id.

4. Deploy, in this order: the relay, the policy Worker (`alchemy deploy --stage prod` in `infra/plana`), the sandbox wake Worker (`alchemy deploy sandboxWake.run.ts --stage prod`), then the web app. Rebuild the sandbox image and the desktop and mobile apps, since they embed the publishable key. Existing sandboxes keep the old key until they are recreated.

5. Check: sign in on the web app, open **Settings → Organization**, pick the customer organization and load it. A member without the admin role gets `Forbidden`.

## How the admin page signs in

The page asks Clerk for a `t3-relay` token for the picked organization and sends it as the bearer. The policy Worker verifies it like the relay does, then requires `org_role` to be `org:admin` and `org_id` to equal the organization in the URL. The static read tokens stay for servers that poll their policy.
