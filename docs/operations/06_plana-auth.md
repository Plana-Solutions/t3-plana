# Plana: sign-in and the organization admin

Plana signs in through BetterAuth, which runs in the policy Worker (`infra/plana`). Public sign-up is off. Company users join by invitation. [Platform staff](../../infra/plana/DEVELOPER_ROLE.md) can have accounts without a company. Desktop, mobile and the manual `t3 connect` CLI login still use upstream's [Clerk setup](./02_connect-setup.md#clerk-setup); Plana doesn't configure it.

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
- **Sandbox inspection.** When a client connects to its own sandbox, the relay also asks `GET /v1/internal/users/:userId/inspection` (same key). Only `{"inspect": true}` adds `orchestration:inspect` to that device's session; a missing route, an error or a slow answer connects without it. The session lasts 10 minutes, open sockets included, unless a reconnect is granted again, so withdrawing the permission takes effect within 12 minutes. A device still waiting for [connect approval](../user/remote-access.md) is not granted it until the reconnect after approval.
- **Relay.** The relay asks the policy Worker for a user's current organizations (`GET /v1/internal/users/:userId/organizations`, authenticated with the policy signing key over the `PlanaPolicyApi` service binding), so a removed member's sandbox stops getting the policy. The policy Worker tells the relay at `/v1/webhooks/plana` when an invite adds someone to an organization (the relay then makes and links their sandbox before first launch) and when a user is deleted.

## Configuration

Secrets are in Infisical project `plana-policy-d-yib`, per stage. CI logs in with Depot OIDC ([Depot CI logins](#depot-ci-logins)). Locally, run `alchemy profile edit --add Infisical` once with API base `https://eu.infisical.com`; `INFISICAL_TOKEN` or `INFISICAL_IDENTITY_ID` in the shell overrides the profile.

| Deployable                     | Where                           | Keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Policy Worker (`infra/plana`)  | folder `/`                      | `PLANA_PROPERTY_LOOKUP_APP` (optional app allowlist), `LANTMATERIET_VER_CLIENT_ID` and `LANTMATERIET_VER_CLIENT_SECRET` (omit `_VER` in production), `PLANA_AUTH_BASE_URL` (`https://dashboard.planasolutions.ai`), `PLANA_AUTH_AUDIENCE`, `RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `T3CODE_RELAY_URL`, `PLANA_ACCOUNT_WEBHOOK_SECRET`, `PLANA_AUTH_SETUP_TOKEN`, `PLANA_PARENT_READER`, `PLANA_PROVISION_CF_ACCOUNT_ID`, `PLANA_PROVISION_CF_TOKEN`, `PLANA_PROVISION_INFISICAL_TOKEN`, `PLANA_NEXT_ORG`, `PLANA_NEXT_DEVELOPERS`, `PLANA_NEXT_MAINTAINER`, `PLANA_NEXT_PASSWORD`, `PLANA_PROPERTY_BASE`, `PLANA_PROPERTY_COMMIT` |
| Relay (`infra/relay`)          | GitHub environment, or `/relay` | `PLANA_AUTH_ISSUER` (same origin as `PLANA_AUTH_BASE_URL`), `PLANA_AUTH_AUDIENCE` (same value), `RELAY_POLICY_STACK` (`PlanaPolicy`, used for service-binding JWKS + policy proxy), `PLANA_ACCOUNT_WEBHOOK_SECRET` (same value)                                                                                                                                                                                                                                                                                                                                                                                                |
| Web (`infra/plana/web.run.ts`) | folder `/`                      | `T3CODE_RELAY_URL` (single-line `https` URL), the same key the Policy Worker reads. The stack derives `VITE_HOSTED_APP_URL`, `VITE_PLANA_AUTH_URL` (same origin) and `VITE_PLANA_POLICY_URL` from the stage                                                                                                                                                                                                                                                                                                                                                                                                                    |

`PLANA_AUTH_AUDIENCE` must match on the Worker and the relay, or the relay rejects every token. `PLANA_ACCOUNT_WEBHOOK_SECRET` is a Standard Webhooks key (`whsec_` plus base64). Without it, or without `T3CODE_RELAY_URL`, a new member gets their sandbox when the app first asks for it. The Policy Worker used to read a separate `PLANA_RELAY_URL`; once the next policy deploy is live, delete that key from `/`. Never set `VITE_HTTP_URL` or `VITE_WS_URL`.

For `pr-<n>` previews, set the same nonempty `PLANA_PREVIEW_POLICY_SIGNING_KEY` in the dev Infisical paths `/` (Policy) and `/relay` (Relay). Keep it separate from `PLANA_POLICY_SIGNING_KEY`, which both services use outside previews.

Once this is live, nothing reads these Clerk values, so delete them: `CLERK_JWT_AUDIENCE`, `CLERK_JWT_TEMPLATE`, `CLERK_PUBLISHABLE_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET` (`/` and `/relay`), `CLERK_SECRET_KEY` in `/`, every `T3CODE_CLERK_*` (`/`, `/relay`, `/sandbox-wake`), and the whole `/clerk-prod-staging` folder. The relay's optional `CLERK_SECRET_KEY` stays only if T3 Chat linking is in use.

## Developer access

Follow the [maintainer procedure](../../infra/plana/DEVELOPER_ROLE.md) to assign a Better Auth platform role. Company owners and admins can manage members without gaining access to diagnostics. Staff can sign in without joining a company. Use a dev company for internal testing.

On a desktop computer, open **Settings → Chat → Developer** in your own Plana sandbox to preview the customer experience. Turning preview off restores inspection while you still have permission. Phones, tablets, unrecognized devices and guests get the customer view. The client reports its device type. Device type alone cannot grant access.

Hosted Plana asks Claude to omit summaries when opening a query without an active inspection session. Codex checks on each turn. Existing Claude queries can keep their initial display setting until reopened. A provider may label progress as thinking. Plana keeps that text private and shows ordinary progress and results. Filtering chat responses does not isolate provider logs or local files from people who can run commands inside the sandbox.

## Local development

- **Executor:** `Setup Worktree` runs `scripts/executor-seed.ts` to seed Executor Next apps into `.local/executor`, and the worktree thread's agent connects to it over authenticated loopback MCP. `vp run executor:seed --stop` stops it. The worktree stays disconnected until you run `vp run executor:seed` again, and it never falls back to the host's shared apps.
- **Hosted Plana on a phone:** with Tailscale connected, run `vp run dev:hosted:share`, open the printed tailnet HTTPS URL, and sign in to Plana. It serves an optimized build against the account's hosted sandbox, so restart it to pick up source changes.

## Invitation and password reset email

An account is active once its email is verified or it has a linked sign-in account. A pending invite can be resent until then.

Better Auth issues the links. The policy Worker sends Swedish plain text through Resend using [Alchemy’s email and password integration](https://alchemy.run/better-auth/sign-in-providers/email-password/). Verify the sending domain in Resend, disable open and click tracking and create a sending-only key restricted to that domain. Use a separate key per stage. Store `RESEND_API_KEY` and `AUTH_EMAIL_FROM` in the stage's Infisical configuration. Set `PLANA_AUTH_BASE_URL` to the dashboard origin serving both `/set-password` and `/api/plana-auth/*` before deploying.

Outside production, also set `AUTH_EMAIL_RECIPIENTS` to a comma-separated list of exact test addresses. For isolated tests, inject the dev `/resend` folder into the test process and use the local dashboard origin. The shared Worker reads the root folder. Omitting all three mail settings outside production skips delivery and logs the message type only. Production requires delivery configuration and allows all recipients.

Test with two controlled inbox aliases. Open the owner's invitation, set a password, sign in and invite a member. Repeat for the member, then request a password reset and sign in with the replacement password. Confirm the messages arrive and link to the intended dashboard. Keep links and keys out of logs.

## Deploy order

Before retiring Braintrust prompts, compare each organization's effective instructions with its locked provider settings. Migrate any required Claude `--append-system-prompt` and Codex `developer_instructions` values before switching. Keep prompt contents and credentials out of deployment logs.

Deploy the policy Worker before the relay when introducing scoped policy tokens. The old Worker rejects new tokens. During the transition the updated Worker serves only base policy to the old relay. Verify sandbox access to the gateway after both steps.

1. Run `node infra/plana/scripts/pack-sandbox-t3.ts` from the repository root. In `infra/plana`, deploy Sandbox Wake with `alchemy deploy sandboxWake.run.ts --stage prod`. This creates the sandbox backup bucket the policy Worker binds.
2. Deploy the policy Worker with `alchemy deploy --stage prod` in `infra/plana`. This creates the auth database, its tables and the `/api/plana-auth/*` route.
3. Deploy the relay with `alchemy deploy --stage prod` in `infra/relay`, with `RELAY_POLICY_STACK=PlanaPolicy` so JWKS and policy lookups use the `PlanaPolicyApi` service binding.
4. Verify the staging dashboard and check a BetterAuth token against the production policy Worker and the production relay's sandbox path. Run `Deploy Web` manually with `promote_betterauth: true` to rebuild the current main commit for production. Green pushes to main automatically deploy only to staging. The `PlanaWeb` stack checks the target dashboard's JWKS and relay `/health` before promoting. Failed checks leave the uploaded version at 0% traffic.

**Staging dashboard.** Keep the Alchemy `dev` stacks and Infisical dev bindings for the existing accounts and workspaces. The `plana-dashboard-web-dev` Worker serves `staging.dashboard.planasolutions.ai`. Keep `dashboard-dev.planasolutions.ai` attached as an alias. The zone's Single Redirect sends GET and HEAD requests from the alias to staging with the original path and query. The zone must route `staging.dashboard.planasolutions.ai/api/plana-auth/*` to `plana-policy-api-dev` ahead of the static site. Manage both rules in Cloudflare. In Infisical dev, set `PLANA_AUTH_BASE_URL` in `/`, `PLANA_AUTH_ISSUER` in `/relay`, and `T3CODE_HOSTED_APP_URL` in `/sandbox-wake` to `https://staging.dashboard.planasolutions.ai`.

**First deployment per stage.** An admin must adopt each existing Wrangler Worker before CI can manage it. Adoption puts the build live at 100% and requires passing health checks. From a clean checkout of main's tip without local env files, run the following in `infra/plana` for staging. Use `--stage prod` only for an approved production cutover. Omit `--adopt` on subsequent deployments.

```bash
(
  unset APP_VERSION NODE_ENV "${!VITE_@}" "${!T3CODE_@}" "${!EXPO_PUBLIC_@}" "${!PLANA_@}"
  PLANA_WEB_COMMIT=$(git rev-parse HEAD) PLANA_WEB_PROMOTE=true alchemy deploy web.run.ts --stage dev --adopt
)
```

> Note: self-service `/delete-user` is disabled; account deletions currently go through internal `PlanaAuth.deleteUser`, which requires relay acceptance of `user.deleted` before touching D1 rows.

## Sandbox server releases

The image seeds T3’s [service launcher](../internals/07_server-updates.md) once. A linked sandbox checks the private T3 mirror at startup and when its tunnel detects a host wake. The policy Worker verifies the sandbox signature and current membership on every download. Set the organization's `limits.updates.mode` to `off` to suspend upgrades. The launcher owns the active version and database rollback. The launcher pauses Litestream before the trial and resumes it after commit or rollback. Queued runs and pending approvals also defer an update.

Deploy the policy Worker before publishing a release. The v2 feed excludes launchers that cannot pause replication. The policy and wake stacks derive the same stage origin by default. If overriding `PLANA_BACKUP_CREDENTIALS_URL` or `PLANA_POLICY_URL`, use the same origin in both the root and `/sandbox-wake` Infisical folders.

Run `node infra/plana/scripts/pack-sandbox-t3.ts` at a clean release commit. The timestamp of the last commit touching tracked server build inputs supplies the numeric Plana suffix. Use a full checkout and verify that the number is higher than the published release. Set `PLANA_RELEASE_NUMBER` to a higher integer if needed. Use the same package for the image and the mirror. On Linux x64 with the image’s Node and npm versions, prepare the T3 archive from the repository root.

```sh
set -eu
package="$PWD/infra/plana/sandbox-image/t3.tgz"
release=$(mktemp -d)
cd "$release"
mkdir runtime
npm install --prefix runtime --no-audit --no-fund "$package"
ln -s node_modules/t3/dist/bin.mjs runtime/t3
version=$(node -p "require('./runtime/node_modules/t3/package.json').version")
runtime/t3 --version
mkdir "v$version"
archive="t3-$version-linux-x64.tar.gz"
tar czf "v$version/$archive" runtime
(cd "v$version" && sha256sum "$archive" > SHA256SUMS)
printf 'version: %s\n' "$version" > latest-linux.yml
```

Upload the two files under `v$version/` to the same prefix in the stage's private EU `PlanaSandboxReleases` bucket. Verify their bytes before publishing `latest-linux.yml` at the bucket root. Never overwrite a version. If a trial rolls back, publish a corrected higher version. An active run defers the update to a later wake. Verify the serving version in the environment descriptor and the committed outcome in `$T3CODE_HOME/runtime/service-state.json`.

A workspace created before the replication-aware launcher needs a one-time bootstrap install on its existing disk. Check its owner and idle state first. Keep the previous executable available and verify a current backup before switching. Rebuilding the image only changes new sandboxes.

Older dev sandboxes can still point to production. Wake reuses an existing sandbox without updating its creation environment. Before starting the new launcher, verify the stage and current membership, then use the stage’s backup key in the control plane to issue fresh credentials with [the same identity inputs as provisioning](../../infra/plana/src/daytonaWake.ts). On that sandbox, use Daytona’s `sandbox.env.setEnv({ env })` for newly launched processes with all four [backup and project file variables](../../infra/plana/src/sandboxBlueprint.ts). Keep tokens out of command arguments and logs. Restart `t3 sandbox-boot` with that environment on the existing disk. Verify the policy origin, authenticated backup and feed reads, and persistence across a cold start. If the boot environment cannot persist the change, leave updates disabled and retain the previous installation.

## Monthly AI spend warnings

Deploy `alchemy deploy aiSpend.run.ts --stage prod` from `infra/plana` after the production policy stack exists. The separate stack reads the managed gateway ID from `PlanaPolicy`. Provide Cloudflare deploy credentials and Infisical EU access. In the policy project's production `/ai-spend` folder, keep `AXIOM_ORG_ID` and `AXIOM_TOKEN` for deploying the dataset, monitors and the Worker's ingest-only token in `plana-lpin`. `AXIOM_TOKEN` therefore needs permission to create API tokens. Unset inherited Axiom variables before deploying, particularly the task-cache credentials from the project root.

The Worker samples month-to-date estimates every 15 minutes. Use the latest value by `orgId` and UTC month. Summing snapshots counts the same usage repeatedly. Empty IDs are unattributed and excluded from company alerts. Gateway metadata is supplied by the sandbox and costs are estimates, so keep these figures out of customer billing.

Each Axiom New Values monitor tracks the company and month together, sending one warning through Plana production Discord at $50 and another at $100. Neither affects requests. Changing the query, tracked column or schedule resets Axiom's learned values. Check the latest dataset timestamp and both monitor histories after deployment.

## Managed AI Gateway (Anthropic & Azure OpenAI)

The `PlanaPolicy` Alchemy stack manages the active gateways with one template. Bedrock and spend reporting reference `PlanaStageGateway` in the shared stages. Each preview retains its generated gateway ID.

| Stage   | Gateway              | Usage                                                 | Managed Cloudflare request logs |
| ------- | -------------------- | ----------------------------------------------------- | ------------------------------- |
| `dev`   | `plana-internal-dev` | Internal tools, development and the staging dashboard | Metadata and payloads           |
| `prod`  | `plana-prod`         | Production                                            | Metadata only                   |
| Preview | Generated ID         | Isolated preview                                      | Metadata only                   |

On `plana-internal-dev`, keep **Require provider credentials** (`byok_only`) enabled in Cloudflare to prevent third-party requests from falling back to Unified Billing. The pinned Alchemy gateway resource does not expose this setting. Verify it after replacing the gateway. Callers can still supply their own provider credentials.

The old gateways `plana-dev` and `plana` were deleted after migration. Keep `plana` in the spend query for historical production usage only.

Each stage has its own account-owned token with [Individual AI Gateway Run](https://developers.cloudflare.com/ai-gateway/configuration/authentication/#scope-a-token-to-specific-gateways) on that gateway's immutable internal ID. The permission covers every provider on that gateway. Give independent apps their own scoped tokens. Account-wide tokens still work across gateways. To isolate upstream quotas, configure separate provider resources in each Infisical environment.

The policy Worker sets `cf-aig-metadata` with `orgId`, `environment`, `app` and `harness` for attribution. It sets [`cf-aig-collect-log-payload`](https://developers.cloudflare.com/ai-gateway/observability/logging/#collect-log-payload-cf-aig-collect-log-payload) per request. Other callers must set this header themselves. The gateway retains up to 100,000 log entries and deletes the oldest first. Metadata comes from callers and cannot enforce access.

Set `PLANA_AI_GATEWAY_DAILY_USD` in the stage's Infisical root to a positive dollar amount for a rolling 24-hour Cloudflare limit. Leave it unset for no cap. Cloudflare estimates may omit BYOK usage. Monitor Azure spend separately.

- **Anthropic** uses `ANTHROPIC_API_KEY` on `plana-prod` only. Internal development and preview gateways accept only Azure OpenAI in the managed provider list. Staging Claude uses a separate CPAMP proxy.
- **Azure embeddings** use the same Azure key as Responses. POST to the stack's `azureOpenAiEmbeddingsUrl` with `cf-aig-authorization: Bearer <gateway run token>`, `cf-aig-no-wholesale: true`, `cf-aig-collect-log-payload: false`, and JSON such as `{"model":"text-embedding-3-small","input":["example"]}`. The embedding deployment is selected per request independently of the Codex model.
- **Azure OpenAI (`codex`, `gpt-6.3-astra`)**: enabled automatically when `AZURE_OPENAI_RESOURCE_NAME` is set in the stage's Infisical `/` folder (`AZURE_OPENAI_API_KEY` is required whenever enabled; optional `AZURE_OPENAI_DEPLOYMENT_NAME`, defaults to `gpt-6.3-astra`). Alchemy stores `AZURE_OPENAI_API_KEY` in Cloudflare Secrets Store as a BYOK provider key (`azure-openai`) and routes Codex to Cloudflare AI Gateway's Azure OpenAI v1 Responses endpoint (`.../azure-openai/{resource}/openai/v1`).
- **Overrides**: set `PLANA_AI_GATEWAY_PROVIDERS` (e.g. `anthropic,azure-openai`, `anthropic`, or `none`) to override auto-detection within the stage’s allowed providers.
- **Org rollout**: new organizations start on `claudeAgent` (`STARTING_ORG_POLICY`). Upgrade the policy Worker before enabling Azure. Until both the host and relay support `x-t3-locked-model: 1`, the host keeps its previous Codex routing so it can reload policy and update. Once both support it, allowing `codex` with Azure enabled locks Codex onto the configured deployment through Cloudflare AI Gateway with per-organization `cf-aig-metadata` attribution and redacted `PLANA_AI_GATEWAY_AUTHORIZATION`.

For gateway-only changes, run the following in `infra/plana` for `dev` first and then `prod`. Review the plan before deploying. Targeted deployment preserves Worker code and previous stack outputs. Until a full policy rollout, use the active gateway IDs above when constructing URLs. Worker headers and new outputs take effect with the next policy rollout.

```sh
alchemy plan --stage dev --include PlanaAiGatewayRunToken --include 'PlanaStageGateway*' --include 'PlanaStageGateway*/**'
alchemy deploy --stage dev --include PlanaAiGatewayRunToken --include 'PlanaStageGateway*' --include 'PlanaStageGateway*/**'
```

## AWS Bedrock on Cloudflare AI Gateway

Production uses the existing `plana-bedrock` alias. Pass `cf-aig-byok-alias: plana-bedrock` on Bedrock requests to `plana-prod`. The `PlanaPolicy` stack binds the externally managed Secrets Store entry `plana-prod_aws-bedrock_plana-bedrock`. During rotation, update the active entry directly because a server-side copy does not track the original.

For a separate IAM deployment, deploy `alchemy deploy aiBedrock.run.ts --stage prod` from `infra/plana` after `PlanaPolicy` exists for that stage. Keeping `PlanaAiBedrock` separate keeps `@alchemy.run/aws` and AWS credentials out of `PlanaPolicy` and `PlanaPolicyApi`. The stack references the stage gateway across stacks via `.ref(...)`, provisions a Bedrock invocation-only IAM user (`BedrockUser`, path `/plana/`) and access key (`BedrockAccessKey`) in the configured AWS profile/region (`AWS_REGION`), and registers `{ accessKeyId, secretAccessKey, region }` as the `aws-bedrock` BYOK provider key on the stage gateway (`.../aws-bedrock/bedrock-runtime/{region}`). Claude Code remains on the gateway's Anthropic route, not Bedrock.

Stack settings: set required `AWS_BEDROCK_MODELS` (comma-separated foundation model IDs or geographic inference profiles such as `eu.anthropic.claude-sonnet-4-6`; bare inference-profile ARNs without an accompanying foundation-model ARN are rejected so IAM always grants both required resources). Optionally set both `AWS_BEDROCK_MONTHLY_BUDGET_USD` and `AWS_BEDROCK_BUDGET_ALERTS` (up to 10 emails and 1 SNS topic ARN) to provision an account-wide monthly `AWS.Budgets.Budget` (`AwsAccountBudget`, account-wide so AWS Marketplace charges for third-party Bedrock models like Claude are included; use a dedicated AWS account to avoid unrelated spend noise).

Scope AWS deploy credentials to `sts:GetCallerIdentity` plus IAM user/inline-policy/tag/access-key actions (`iam:*User*`, `iam:*AccessKey*`) on `arn:aws:iam::<account>:user/plana/*` (plus `budgets:*` when `AWS_BEDROCK_MONTHLY_BUDGET_USD` is set). The runtime user intentionally omits `aws-marketplace:*`, so enable Anthropic or other third-party serverless models once with an admin identity on a fresh AWS account. Replace `BedrockAccessKey` to rotate, and run `alchemy destroy aiBedrock.run.ts --stage prod` before replacing or destroying `PlanaPolicy`.

## Depot CI logins

The `PlanaCi` stack manages the main-branch deploy identity and the two task-cache secrets. Reconcile this stack to revoke the former `depot-ci-plan` identity and verify that it no longer has Infisical access. An admin deploys it by hand with `alchemy deploy ci.run.ts --stage prod` from `infra/plana`; CI never does. Provide `DEPOT_TOKEN`, `DEPOT_ORG_ID` and Infisical EU access.

`T3_TASK_CACHE_READ_TOKEN` (`ci-reader`) and `T3_TASK_CACHE_WRITE_TOKEN` (`ci-depot`) come from the `CiReaderToken` and `CiDepotToken` random resources of the `T3TaskCache` prod stack, which `PlanaCi` reads from the shared Cloudflare state store. No token file is involved. To rotate one, delete its record with `alchemy state rm T3TaskCache/prod/CiReaderToken` (or `CiDepotToken`) from `infra/task-cache`, deploy `T3TaskCache` so it mints a new token and serves its digest, then deploy `PlanaCi`. After a reader rotation, refill any local `~/.config/t3-task-cache/ci-reader.json` ([task cache](../../infra/task-cache/README.md)). CI jobs between the two deploys fail to authenticate to the cache and fall back to running tasks. Add `--force` to the `PlanaCi` deploy after a Depot value was changed by hand: the plan compares against saved state, not the live value.

## Sandbox display name

Sandbox Wake sets `T3CODE_ENVIRONMENT_LABEL=Plana` when it creates a Daytona sandbox. T3 uses this as the machine name when the effective `environmentName` is empty. The image stays generic. Resuming an older sandbox keeps its original environment variables.

A locked company `environmentName` wins. Otherwise a saved name takes precedence over an unlocked company default, including defaults set after the rename. Check the stored policy first. The CLI shows the local name or machine fallback, so verify the effective name in the connected client too.

Inside the target sandbox, check that `T3CODE_HOME` points to its `/var/lib/t3/<environment-id>` directory. Run `t3 environment name --base-dir "$T3CODE_HOME"` to inspect the name. If an older sandbox still shows the raw hostname and has no custom or company name, run `t3 environment name "Plana" --base-dir "$T3CODE_HOME"` once. This preserves the environment ID, disk and chats.

Use `t3 environment name --reset --base-dir "$T3CODE_HOME"` to remove the saved name and follow company defaults again. Without a company name, reset reveals the original hostname on older sandboxes and `Plana` on newly provisioned ones.

## Executor access for members

Policy locks the organization's Executor Next URL on scoped sandbox reads. The URL names a connection and carries no credentials. Cross-organization reads and admin policy edits never expose the private runtime record. Existing `PLANA_EXECUTOR_CONNECTIONS`, `PLANA_EXECUTOR_MCP_URL` and `PLANA_FILE_ORGS` belong to the legacy deployment. Preserve them and their resources. Never add a new customer to those settings.

The dedicated member bot owns a [scoped connection](https://executor.sh/docs/mcp/scoped-connections). New connections start with all tools and events on the company's own property app copy. Plana leaves existing connection policies intact, including older selections of individual tools.

Manage access in Executor Next. Share an additional app with the company's group, then open **Connections** as the owning bot and edit the company's existing connection. Choose apps, accounts, tools and events there. Saved changes apply on the next authorization check, including for existing OAuth grants. Keep the company's copy available for project and file reads and keep the shared base and management tools out of the connection.

Approve **Plana company workspaces** once as the dedicated bot during company setup. Policy keeps the scoped refresh grant in the EU organization object. Each signed sandbox policy carries a short-lived, member-specific credential for the Policy MCP endpoint. Each request checks current membership and uses the company's assigned connection. Keep bot passwords and OAuth tokens outside sandboxes.

When a member leaves, remove their Plana membership. Removal first blocks new wakes, stops the sandbox and disconnects its relay link. It keeps the sandbox disk and backups. After re-invitation, sign in again to refresh membership. On an unlinked wake, the worker verifies the sandbox ownership labels and stages the five-minute relay grant under `/run/t3-enrollment` while connecting. If the retained credential returns HTTP 401 at startup, the server and connect CLI use the unspent grant to request fresh policy. The relay checks the account, sandbox, pending deletion and live membership in the original organization. The normal link proof consumes the grant. The worker removes the temporary file and restarts the server with its new credential.

Deploy the relay before the wake worker and use a sandbox runtime that supports enrollment policy. Older retained runtimes may still stop before relinking. If recovery fails, preserve the disk and backups and escalate. Do not clear the credential or bypass policy checks. If the relay or Daytona is unavailable, retry removal once service recovers. Deploy the sandbox wake Worker and relay before enabling removal on the policy Worker. Revoke any earlier per-sandbox OAuth grants separately. Revoking the company grant in Executor disconnects the whole company. Use **Verify again** and approve a new grant to restore service. After replacing a grant, revoke the superseded client in Executor.

## Sharing a company chat

In hosted Plana, choose **Share with colleagues** from the chat menu or command palette. Enter work email addresses from the same organization. Saving replaces the recipient list. Resolve pending messages before changing recipients. Colleagues can open the chat in **Shared with me** and propose messages or files. The owner chooses which ones to send. Sharing includes earlier messages, live progress and app results. Guests never receive command output, tool arguments, technical errors or reasoning summaries.

The dashboard proxies guest routes to the owner's managed tunnel. Policy and the relay must use the same stage and tunnel zone. The owner needs a server with organization sharing support and its own signed files token. The conversation remains in that sandbox. With the [account webhook](02_connect-setup.md#account-webhook) configured, opening a shared chat asks the relay to wake the owner's linked sandbox. Only the owner can establish the initial link. Without the webhook, the owner must keep the sandbox online.

Before a pilot, share a test chat with a second member, pause the owner's sandbox and open the chat as the member. Verify that history loads, the owner can approve a proposed message and revoking the share ends access. Seeing the chat in **Shared with me** verifies the directory only. If opening it fails, check the webhook configuration and the owner's managed tunnel.

**Stop sharing**, archiving or deleting the chat ends access. Membership removal cuts off new requests and the stream checks both memberships again before forwarding data after 30 seconds. Rejoining does not restore old shares.

## Company file storage

The onboarding workflow creates a dedicated EU R2 bucket per organization and stage, a bucket-only reader for the app and a separate bucket-only read/write parent for Policy. The latter signs temporary grants under `orgs/<organizationId>/` only after a live membership check. Credentials are written to separate Infisical folders. Keep all three provisioning folders out of sandbox environments.

Every member can upload a folder. Policy checks live membership and streams each new original with an atomic create-only condition. A duplicate path keeps the original bytes. A new company uses the private parent for its own bucket without requiring a Worker binding.

For maintainer imports use [the seed command](../../infra/plana/scripts/seed-project-files.ts) with the exact organization ID. For migrations, pause writes and copy only that organization's prefix. Compare keys and bytes, and reconcile late writes from previously issued grants. Keep the original data until verification is complete.

Removing a membership blocks new policy reads and file grants. Already issued R2 credentials can remain valid for up to an hour. Previously authorized direct Executor sessions require separate revocation.

## Sandbox files

New sandboxes mount the organization's R2 `files/` and `projects/` under `/mnt/plana` for reading. Wait for `mountpoint -q /mnt/plana/outputs` before saving organization-wide results there. When storage is unavailable, the path rejects writes. If a previous image left local files there, boot moves them to a private `/mnt/plana/.local-recovery-*/outputs` directory and logs the location. Review those files before copying them into company storage. A sandbox created before this change needs the new image and its own files endpoint and signed token. Never copy those credentials from another sandbox.

For project results, resolve the project's folder through its Executor app. Run `plana-sandbox-files --project <slug>` in the sandbox while working on that project. Wait for `mountpoint -q /mnt/plana/project-outputs/<slug>` to succeed before writing there. This mount grants writes only to `projects/<slug>/outputs/`. Stop the command with SIGTERM after closing the files. The read-only project tree shows the same objects once its directory cache refreshes.

## Set up provisioning for a stage

Deploy the platform once for each authorized stage. Review the Policy plan for an additive migration on the existing EU auth database, the EU native workflow and the existing per-organization Durable Object. Stop on any proposed replacement or removal of legacy resources. Customer setup runs separately and requires no shared deployment.

- In Infisical EU create private folders `/executor-files`, `/executor-bots` and `/plana-parents`. Give the Worker a stage-specific, read-only service token for **only** `/plana-parents` as `PLANA_PARENT_READER`. Keep it valid and rotate before expiry. Use the existing sandbox backup signing key shared with SandboxWake. An isolated dev Worker without backups can use `PLANA_FILES_SIGNING_KEY` with its dev grant issuer.
- Configure a random `PLANA_AUTH_SETUP_TOKEN` so Operations and `auth-setup.ts` can request onboarding status, transitions, consent submission and owner invitations without holding cloud or Executor credentials.
- Configure scoped provisioning credentials in the stage's Infisical `/` folder for the `PlanaOnboard` Cloudflare Effect Workflow: `PLANA_PROVISION_CF_ACCOUNT_ID`, `PLANA_PROVISION_CF_TOKEN` (scoped strictly to R2 Bucket Edit and Account API Tokens Edit, distinct from any deploy token), `PLANA_PROVISION_INFISICAL_TOKEN` (stage-scoped read/create access to `/executor-files`, `/executor-bots` and `/plana-parents`), and Executor settings `PLANA_NEXT_ORG`, `PLANA_NEXT_DEVELOPERS`, `PLANA_NEXT_MAINTAINER`, `PLANA_NEXT_PASSWORD`, `PLANA_PROPERTY_BASE` and `PLANA_PROPERTY_COMMIT`. The workflow targets `executor-next.planasolutions.ai` (for isolated dev, set `PLANA_NEXT_ORIGIN` to a loopback self-host). No standalone Node runner, container or polling cron is required.
- [Plana Operations](https://plana-operations.executor.apps.planasolutions.ai) is a private Apps v2 app on the internal Executor host. Its [private Git repository](https://executor.planasolutions.ai/git/yGSGpADRfmwNNG40TGFjalqaL1PzbPFc/plana-operations.git) owns the dashboard, tools and bundled skill. Rebuild `ui/dist` with Vite before deploying UI changes because the internal host lacks the page build dependencies. Keep Operations separate from the customer host. Use a separate private app for another stage so the production app stays pinned to production.
- Verify the audience before configuring `MAINTAINER_ORG`, `STAGE`, `POLICY_ORIGIN` and the stage's secret `SETUP_TOKEN`. Tools and dashboard require an owner or admin in the pinned internal organization with access to the app. Never put cloud, parent, bot or Infisical credentials in Operations.

### Verify an existing internal dev app

For an already provisioned internal organization, set `PLANA_DEV_ASSIGNMENT` in the dev policy project's root to the [DevAssignment](../../infra/plana/src/provisioning/model.ts) JSON, including the deployed app's public file key. Confirm the deployment uses the dev Policy origin. Pin the source and commit to the template revision used for the copy. The organization must match `PLANA_INTERNAL_ORG_ID`. While this setting is present, dev onboarding only verifies that organization. It cannot create new companies' resources.

Before the first deploy or upgrade, a maintainer must read the deployed copy's `ASSESSMENT_OUTCOMES` in Executor. Record the observed setting in the assignment's `assessment` object with `app` and `deployment` matching the verified copy and `profile` set to the observed `standard` or `property` value. An existing assignment without this record will block deployment. The bot cannot read management settings. Repeat this check after any change to the setting or deployment, including before re-verification. Changes to live settings alone are invisible to the bot.

Use `PLANA_DEV_FILE_READER` with read access to dev `/executor-files` and `/executor-bots`, `PLANA_DEV_TOKEN_READER` with Account API Tokens Read, and the separate dev `PLANA_PARENT_READER` above. Keep the maintainer password and provisioning write tokens out of dev. Renew the readers before expiry and redeploy the dev Policy Worker. Use the normal setup and bot consent flow below. Review any change in deployment, app identity or audience before updating the assignment.

## Create a customer

Use the [maintainer onboarding skill](../../.agents/skills/plana-onboard/SKILL.md) and Operations on the authorized stage. They cover start, consent, status, resume, verify and the first owner invitation. The Cloudflare Effect Workflow automatically provisions EU R2 storage, tokens, Infisical secrets, the Executor bot, group, pinned property-base copy, audience and scoped connection, then blocks on bot consent.

A run can fail before its first database write. **Resume** checks the deterministic execution ID and keeps a healthy generation. During **Verify again**, the last active configuration continues serving members. Legacy bucket and connection bindings alone never authorize an invitation. Preserve existing companies and their original configuration. Admins invite employees from **Settings → Organization**.

## Cutover from Clerk

Nothing carries over from Clerk: everyone is invited again and sets a new password. Policies stored under a Clerk `org_…` id aren't found under the new organization id; re-publish each through the policy API. Sandboxes were linked to Clerk user ids, so each user gets a new sandbox.

## Editing the company policy

Use the policy service with a signed-in owner or admin bearer token. Read `GET /v1/orgs/:orgId/policy`, then send the updated policy document to the same URL with `PUT` and the response ETag in `If-Match`. On 412, fetch the policy again and reconcile the concurrent edit. The service checks the signed role and live membership. Member management stays in **Settings → Organization**.

## The starting policy

The policy service creates a new organization's policy from [`packages/shared/src/planaStartingPolicy.ts`](../../packages/shared/src/planaStartingPolicy.ts) the first time it is read. It is Plana's look as ordinary policy entries: the name and logo, the hidden surfaces, `defaultTheme` locked to the published `plana` theme, and client defaults such as Swedish and one-line sidebar rows. A web build with `VITE_PLANA_POLICY_URL` shows the same policy before anyone signs in, until the organization's own policy arrives.

## Check

Open the invitation in a private window, set a password, and sign in on `dashboard.planasolutions.ai`. **Settings → Organization** lists the members. A member gets `Forbidden` when publishing a policy. `https://dashboard.planasolutions.ai/api/plana-auth/jwks` returns a key set.
