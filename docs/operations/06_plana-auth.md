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

| Deployable                    | Where                           | Keys                                                                                                                                                                                                                                                               |
| ----------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Policy Worker (`infra/plana`) | folder `/`                      | `PLANA_AUTH_BASE_URL` (`https://dashboard.planasolutions.ai`), `PLANA_AUTH_AUDIENCE`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `PLANA_RELAY_URL`, `PLANA_ACCOUNT_WEBHOOK_SECRET`, `PLANA_AUTH_SETUP_TOKEN`, `PLANA_RUNNER_TOKEN`, `PLANA_PARENT_READER`                |
| Relay (`infra/relay`)         | GitHub environment, or `/relay` | `PLANA_AUTH_ISSUER` (same origin as `PLANA_AUTH_BASE_URL`), `PLANA_AUTH_AUDIENCE` (same value), `RELAY_POLICY_STACK` (`PlanaPolicy`, used for service-binding JWKS + policy proxy; or explicit `PLANA_AUTH_JWKS_URL`), `PLANA_ACCOUNT_WEBHOOK_SECRET` (same value) |
| Web build (`apps/web`)        | build environment               | `VITE_PLANA_AUTH_URL` (same origin), `VITE_PLANA_POLICY_URL`                                                                                                                                                                                                       |

`PLANA_AUTH_AUDIENCE` must match on the Worker and the relay, or the relay rejects every token. `PLANA_ACCOUNT_WEBHOOK_SECRET` is a Standard Webhooks key (`whsec_` plus base64). Without it, or without `PLANA_RELAY_URL`, a new member gets their sandbox when the app first asks for it. Never set `VITE_HTTP_URL` or `VITE_WS_URL`.

Once this is live, nothing reads these Clerk values, so delete them: `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `CLERK_PUBLISHABLE_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (`/` and `/relay`), `CLERK_SECRET_KEY` in `/`, every `T3CODE_CLERK_*` (`/`, `/relay`, `/sandbox-wake`), and the whole `/clerk-prod-staging` folder. The relay's optional `CLERK_SECRET_KEY` stays only if T3 Chat linking is in use.

## Hosted product analytics

Configure `PLANA_POSTHOG_PROJECT_TOKEN` in the stage's Infisical `/relay` folder. Use the public
PostHog EU project token for Plana development in dev and Plana prod in production. Never use a
personal API key. Deploy the relay and update the sandbox server image. Existing sandboxes need
the updated server before they can use this route. Subsequent token changes need only a relay deploy.

Before production rollout, use a development account to connect, load the app catalog and send
one message. In PostHog, filter to `source = plana_t3` and check the same pseudonymous user and
organization across authentication, readiness, message and reply. Use the first occurrence per
user for onboarding because clients reconnect. To stop collection, remove the token and redeploy
the relay. An organization can also deny telemetry in managed policy.

### Customer reporting

First setup reserves a report ID for the company. Leave the key blank for a new report.
For a dashboard prepared before onboarding, use its reserved UUID v4 in Operations or pass
`--report-key` to `auth-setup --action start`. The [report ID](../../infra/plana/src/provisioning/model.ts)
binds that key to the stage and initial slug. Check the ID in status. Keep the reservation with
the customer's private onboarding record. Never derive it from a display name or copy it from dev.
An existing assignment cannot be changed by repeating start, resume or verify.

Standard assessments support confirmed active minutes. Choose **Property and leasing**
(`--outcomes property`) at first setup to add municipal review, tenant notification, use and
leasing measurements. Pin a compatible running property template with the `ASSESSMENT_OUTCOMES`
setting and the file access contract expected by the runner. Copies are independent. Verify
the template version before starting the copy. Existing copies need a separate upgrade.

Use the [activity](../../infra/plana/reporting/plana_t3_activity.sql) and
[run](../../infra/plana/reporting/plana_t3_runs.sql) definitions as unmaterialized PostHog SQL
views named after their files. Filter by the assigned `reporting_id` and `organization_id`
before aggregating. For a reserved report, return no data unless exactly one organization
matches the reservation. Restrict dashboard access separately. Event filters are not access
controls. Use explicit `{filters.dateRange.from}` and `{filters.dateRange.to}` bounds on
`timestamp` for saved views. Count distinct questions and assessments. For outcomes select
one whole snapshot with the highest revision in the period so clearing a field takes effect.
Count priced runs alongside total runs and leave unpriced amounts null.

## Invitation and password reset email

Better Auth issues the links. The policy Worker sends Swedish plain text through Resend using [Alchemy’s email and password integration](https://alchemy.run/better-auth/sign-in-providers/email-password/). Verify the sending domain in Resend, disable open and click tracking and create a sending-only key restricted to that domain. Use a separate key per stage. Store `RESEND_API_KEY` and `AUTH_EMAIL_FROM` in the stage's Infisical configuration. Set `PLANA_AUTH_BASE_URL` to the dashboard origin serving both `/set-password` and `/api/plana-auth/*` before deploying.

Outside production, also set `AUTH_EMAIL_RECIPIENTS` to a comma-separated list of exact test addresses. For isolated tests, inject the dev `/resend` folder into the test process and use the local dashboard origin. The shared Worker reads the root folder. Omitting all three mail settings outside production skips delivery and logs the message type only. Production requires delivery configuration and allows all recipients.

Test with two controlled inbox aliases. Open the owner's invitation, set a password, sign in and invite a member. Repeat for the member, then request a password reset and sign in with the replacement password. Confirm the messages arrive and link to the intended dashboard. Keep links and keys out of logs.

## Deploy order

1. Run `node infra/plana/scripts/pack-sandbox-t3.ts` from the repository root. In `infra/plana`, deploy Sandbox Wake with `alchemy deploy sandboxWake.run.ts --stage prod`. This creates the sandbox backup bucket the policy Worker binds.
2. Deploy the policy Worker with `alchemy deploy --stage prod` in `infra/plana`. This creates the auth database, its tables and the `/api/plana-auth/*` route.
3. Deploy the relay with `alchemy deploy --stage prod` in `infra/relay`, with `RELAY_POLICY_STACK=PlanaPolicy` so JWKS and policy lookups use the `PlanaPolicyApi` service binding.
4. Verify a BetterAuth token against both the prod policy Worker and the prod relay's sandbox path, then promote the staged web build via `Deploy Web` (`workflow_dispatch` with `promote_betterauth: true`) and set repo variable `PLANA_AUTH_PROD_READY=true` to re-enable automatic `main` web promotion.

> Note: self-service `/delete-user` is disabled; account deletions currently go through internal `PlanaAuth.deleteUser`, which requires relay acceptance of `user.deleted` before touching D1 rows.

## Monthly AI spend warnings

Deploy `alchemy deploy aiSpend.run.ts --stage prod` from `infra/plana` after the production policy stack exists. The separate stack reads the managed gateway ID from `PlanaPolicy`. Provide Cloudflare deploy credentials and Infisical EU access. In the policy project's production `/ai-spend` folder, keep `AXIOM_ORG_ID` and `AXIOM_TOKEN` for deploying the dataset and monitors in `plana-lpin`, plus `AI_SPEND_INGEST_TOKEN` with ingest-only access to `plana-ai-spend`. Unset inherited Axiom variables before deploying, particularly the task-cache credentials from the project root.

The Worker samples month-to-date estimates every 15 minutes. Use the latest value by `orgId` and UTC month. Summing snapshots counts the same usage repeatedly. Empty IDs are unattributed and excluded from company alerts. Gateway metadata is supplied by the sandbox and costs are estimates, so keep these figures out of customer billing.

Each Axiom New Values monitor tracks the company and month together, sending one warning through Plana production Discord at $50 and another at $100. Neither affects requests. Changing the query, tracked column or schedule resets Axiom's learned values. Check the latest dataset timestamp and both monitor histories after deployment.

## Sandbox display name

Sandbox Wake sets `T3CODE_ENVIRONMENT_LABEL=Plana` when it creates a Daytona sandbox. T3 uses this as the machine name when the effective `environmentName` is empty. The image stays generic. Resuming an older sandbox keeps its original environment variables.

A locked company `environmentName` wins. Otherwise a saved name takes precedence over an unlocked company default, including defaults set after the rename. Check **Edit company policy** first. The CLI shows the local name or machine fallback, so verify the effective name in the connected client too.

Inside the target sandbox, check that `T3CODE_HOME` points to its `/var/lib/t3/<environment-id>` directory. Run `t3 environment name --base-dir "$T3CODE_HOME"` to inspect the name. If an older sandbox still shows the raw hostname and has no custom or company name, run `t3 environment name "Plana" --base-dir "$T3CODE_HOME"` once. This preserves the environment ID, disk and chats.

Use `t3 environment name --reset --base-dir "$T3CODE_HOME"` to remove the saved name and follow company defaults again. Without a company name, reset reveals the original hostname on older sandboxes and `Plana` on newly provisioned ones.

## Executor access for members

Policy locks the organization's Executor Next URL on scoped sandbox reads. The URL names a connection and carries no credentials. Cross-organization reads and admin policy edits never expose the private runtime record. Existing `PLANA_EXECUTOR_CONNECTIONS`, `PLANA_EXECUTOR_MCP_URL` and `PLANA_FILE_ORGS` belong to the legacy deployment. Preserve them and their resources. Never add a new customer to those settings.

The dedicated member bot owns a [scoped connection](https://executor.sh/docs/mcp/scoped-connections) to a single approved property app. Keep the bot's password and browser outside every sandbox. For each sandbox, open **Settings → Tools**, use native OAuth as the owning bot and check the exact connection before consenting. T3 stores and refreshes that grant for the locked URL. Never share a maintainer session, a personal token or an unscoped connection with a customer.

When a member leaves, remove their Plana membership and revoke their OAuth grant in Executor. Removal first blocks new wakes, stops the sandbox and disconnects its relay link. It keeps the sandbox disk and backups. If the relay misses a re-invitation, signing in again after service recovers lets the relay verify the new membership before relinking the sandbox. If the relay or Daytona is unavailable, retry removal once service recovers. Deploy the sandbox wake Worker and relay before enabling removal on the policy Worker. If individual grants cannot be identified, revoke the bot connection and reauthorize the remaining sandboxes. Removing Plana membership alone does not revoke existing Executor credentials.

## Sharing a company chat

In hosted Plana, choose **Share with colleagues** from the chat menu or command palette. Enter work email addresses from the same organization. Saving replaces the recipient list. Resolve pending messages before changing recipients. Colleagues can open the chat in **Shared with me** and propose messages or files. The owner chooses which ones to send. Sharing includes earlier messages, command output and displayed reasoning.

The dashboard proxies guest routes to the owner's managed tunnel. Policy and the relay must use the same stage and tunnel zone. The owner needs a server with organization sharing support and its own signed files token. The conversation remains in that sandbox. With the [account webhook](02_connect-setup.md#account-webhook) configured, opening a shared chat asks the relay to wake the owner's linked sandbox. Only the owner can establish the initial link. Without the webhook, the owner must keep the sandbox online.

Before a pilot, share a test chat with a second member, pause the owner's sandbox and open the chat as the member. Verify that history loads, the owner can approve a proposed message and revoking the share ends access. Seeing the chat in **Shared with me** verifies the directory only. If opening it fails, check the webhook configuration and the owner's managed tunnel.

**Stop sharing**, archiving or deleting the chat ends access. Membership removal cuts off new requests and the stream checks both memberships again before forwarding data after 30 seconds. Rejoining does not restore old shares.

## Company file storage

A protected Alchemy stack per organization and stage owns an EU bucket, a bucket-only reader for the app and a separate bucket-only read/write parent for Policy. The latter signs temporary grants under `orgs/<organizationId>/` only after a live membership check. The trusted runner writes the credentials to separate Infisical folders. Keep all three provisioning folders out of sandbox environments.

Every member can upload a folder. Policy checks live membership and streams each new original with an atomic create-only condition. A duplicate path keeps the original bytes. A new company uses the private parent for its own bucket without requiring a Worker binding.

For maintainer imports use [the seed command](../../infra/plana/scripts/seed-project-files.ts) with the exact organization ID. For migrations, pause writes and copy only that organization's prefix. Compare keys and bytes, and reconcile late writes from previously issued grants. Keep the original data until verification is complete.

Removing a membership blocks new policy reads and file grants. Already issued R2 credentials can remain valid for up to an hour. Follow the Executor revocation steps above separately.

## Sandbox files

New sandboxes mount the organization's R2 `files/` and `projects/` under `/mnt/plana` for reading. Wait for `mountpoint -q /mnt/plana/outputs` before saving organization-wide results there. When storage is unavailable, the path rejects writes. If a previous image left local files there, boot moves them to a private `/mnt/plana/.local-recovery-*/outputs` directory and logs the location. Review those files before copying them into company storage. A sandbox created before this change needs the new image and its own files endpoint and signed token. Never copy those credentials from another sandbox.

For project results, resolve the project's folder through its Executor app. Run `plana-sandbox-files --project <slug>` in the sandbox while working on that project. Wait for `mountpoint -q /mnt/plana/project-outputs/<slug>` to succeed before writing there. This mount grants writes only to `projects/<slug>/outputs/`. Stop the command with SIGTERM after closing the files. The read-only project tree shows the same objects once its directory cache refreshes.

## Set up provisioning for a stage

Deploy the platform once for each authorized stage. Review the Policy plan for an additive migration on the existing EU auth database, the EU native workflow and the existing per-organization Durable Object. Stop on any proposed replacement or removal of legacy resources. Customer setup runs separately and requires no shared deployment.

- In Infisical EU create private folders `/executor-files`, `/executor-bots` and `/plana-parents`. Give the Worker a stage-specific, read-only service token for **only** `/plana-parents` as `PLANA_PARENT_READER`. Keep it valid and rotate before expiry. Use the existing sandbox backup signing key shared with SandboxWake. An isolated dev Worker without backups can use `PLANA_FILES_SIGNING_KEY` with its dev grant issuer.
- Configure separate, random `PLANA_AUTH_SETUP_TOKEN` and `PLANA_RUNNER_TOKEN` values. Setup can request work and explicitly invite an owner. Only the runner can claim a step and return its result. Neither token is a customer credential.
- Run [the trusted Node runner](../../infra/plana/scripts/provision.ts) from `infra/plana` on a maintainer host with outbound HTTPS. Supply `PLANA_POLICY_URL`, `PLANA_RUNNER_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `INFISICAL_API_URL=https://eu.infisical.com` and `INFISICAL_TOKEN` through secure environment injection. It needs Alchemy state, R2 provisioning and account token management, plus read/create access to the three provisioning folders. Restrict its Infisical identity to the intended project and stage.
- For customer automation configure `PLANA_NEXT_ORG`, `PLANA_NEXT_DEVELOPERS`, `PLANA_NEXT_MAINTAINER`, `PLANA_NEXT_PASSWORD`, `PLANA_PROPERTY_BASE` and `PLANA_PROPERTY_COMMIT` on that host. Use a dedicated maintainer of the approved running base. The runner targets `executor-next.planasolutions.ai`. For isolated dev, set `PLANA_NEXT_ORIGIN` to a separate loopback self-host running the same upstream release. A loopback connection is for rehearsal only.
- Publish [Plana Operations](../../infra/plana/operations) as a **private** Apps v2 app on an internal maintainer instance supporting its pinned framework. Keep `executor.planasolutions.ai` separate from the customer host. Check the installed framework release first. Use an isolated internal v2 host if the internal production instance runs an older release. Configure `MAINTAINER_ORG`, `STAGE`, `POLICY_ORIGIN` and secret `SETUP_TOKEN` there. The latter is the stage's setup token. Never put runner, cloud, parent, bot or Infisical credentials in Operations. Verify its audience before enabling the app. Tools and dashboard require an owner or admin in the pinned internal organization.

## Create a customer

Use the [maintainer onboarding skill](../../.agents/skills/plana-onboard/SKILL.md) and Operations on the authorized stage. Check the exact slug and name, start setup, then save the Better Auth ID. The workflow resumes from completed resource assignments. The runner can process one item with `--once` or stay attached. Start it with `--interactive` for verification.

```sh
node scripts/provision.ts --stage dev --interactive
```

Open the consent URL on the trusted machine in a private browser signed in as the dedicated bot. Verify the host and connection and approve the native prompt. Copy the full loopback redirect into the masked prompt, even if the browser reports no listener. Keep this URL out of chat and logs. The runner checks refreshed access to the copy and denial of management tools, revokes the verification grant and checks rejection. Policy separately checks temporary R2 access before activating the private runtime. Sandbox OAuth remains separate.

Use **Resume** after resolving a blocker, recovering an abandoned runner lease or seeing a failed initial workflow. A run can fail before its first database write. Resume checks the deterministic execution ID and preserves a healthy generation. **Verify again** performs fresh checks on a ready company. The last active configuration continues serving members during verification. Invitations require a successful current run and configured email delivery. Verify sender, templates and dashboard link origin separately.

The CLI supports the same operations with `PLANA_POLICY_URL` and `PLANA_AUTH_SETUP_TOKEN`. It defaults to a dry run. Add `--apply` for an authorized change. Pin the ID after start.

```sh
node scripts/auth-setup.ts --stage dev --customer 'genova=Genova' --action start
node scripts/auth-setup.ts --stage dev --customer 'genova=Genova' --action status --org "$org"
```

Legacy bucket and connection bindings alone never authorize an invitation. Preserve existing companies and their original configuration. Use the existing owner account to manage employees.

Send the first owner invitation only after explicit approval of the address. Check the dry run with `--action invite --org "$org" --admin "$owner"` before applying. A pending owner may already have received mail, even if delivery timed out. Check delivery before a separately approved `--action resend`. Active owners receive no new link. Admins invite employees from **Settings → Organization**.

## Cutover from Clerk

Nothing carries over from Clerk: everyone is invited again and sets a new password. Policies stored under a Clerk `org_…` id aren't found under the new organization id; re-publish each from the policy editor. Sandboxes were linked to Clerk user ids, so each user gets a new sandbox.

## Editing the company policy

**Edit company policy** at the top of Settings shows for owners and admins. It sends the signed-in user's Plana token to the policy service, which takes the organization from the token and refuses members and other organizations. The web build needs `VITE_PLANA_POLICY_URL`: `https://policy.planasolutions.ai` in production, or the `plana-policy-api-dev` workers.dev address for dev. The policy service answers any origin, because every route needs a bearer token, and desktop strips its `Origin` on remote requests.

## The starting policy

The policy service creates a new organization's policy from [`packages/shared/src/planaStartingPolicy.ts`](../../packages/shared/src/planaStartingPolicy.ts) the first time it is read. It is Plana's look as ordinary policy entries: the name and logo, the hidden surfaces, `defaultTheme` locked to the published `plana` theme, and client defaults such as Swedish and one-line sidebar rows. An admin changes or removes them under **Edit company policy** like any other entry. A web build with `VITE_PLANA_POLICY_URL` shows the same policy before anyone signs in, until the organization's own policy arrives.

## Check

Open the invitation in a private window, set a password, and sign in on `dashboard.planasolutions.ai`. **Settings → Organization** lists the members. A member gets `Forbidden` when publishing a policy. `https://dashboard.planasolutions.ai/api/plana-auth/jwks` returns a key set.
