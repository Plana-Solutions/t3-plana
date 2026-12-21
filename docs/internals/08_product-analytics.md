# Product analytics

The server owns analytics delivery, opt-out, and identity for every connected client. Clients never
load an analytics browser SDK, and visiting hosted web without an authenticated connection does not
count as product use.

## Hosted Plana

A Plana sandbox can outlive an organization switch, so its creation labels and cached policy cannot
establish membership. Only a live, accepted authenticated relay policy response (200 or 304)
enables delivery. It supplies the PostHog EU project token, the hashed owner and organization IDs
and the optional report ID. A failed refresh keeps policy enforcement but suspends analytics.
Losing or changing the binding, including the report ID, permanently invalidates pending events
and retries, even if the same IDs return.

The owner hash is the PostHog distinct ID and the organization hash is an event property. The
report ID selects a report and never grants access to the organization. Measurement cannot see
failed sign-ins or identify individual guests.

Never attach a raw URL, chat transcript or file contents. Answer previews stay in the browser. Only
an explicitly submitted answer comment goes to Braintrust, keyed by trace ID, and a missing trace or
failed write never blocks the PostHog submission. Anonymous agent feedback stays local. Page visits
carry only the page kind and, for cases, the project reference, under the same consent and
pseudonymization as writes. The install-based rules below apply to standard T3 ingestion.

Bump `schema_version` when a field changes meaning. Never join by proximity in time. Runs without a
binding, or that settle under another membership, are excluded. Cost is a main-agent USD estimate
at cached public model rates. Unpriced runs carry no amount, so report pricing coverage alongside
spend. Child work, negotiated rates and invoices are outside it.
[Executor receipts](../operations/07_plana-mcp-apps.md#6-assessment-receipts) are the only evidence
of assessment outcomes.

## Identity

- **`distinct_id` is the install id.** Both are the hash of a random id persisted in the state
  directory. Events carry it under both names because older builds derived `distinct_id` from the
  Codex or Claude sign-in files, so the ingest side counts installs by `installId`.
- **Identity never comes from a provider.** Do not read a provider's sign-in files or derive an id
  or owner from a user's OpenAI, Claude, or other provider account, even hashed: users did not sign
  in to those to be identified by T3 Code.
- **Resolve owners at query time.** `install.owner_observed` links installs to owners (Connect
  account, client device). Two Connect accounts are never merged as one person.
- **Hash everywhere with [one helper](../../packages/shared/src/telemetryId.ts).** Clients and
  servers hash with the same SHA-256 helper so IDs correlate; the server accepts only hashes from
  clients.

## Attribution boundaries

- Client dimensions (`surface`, etc.) belong to the event's WebSocket connection, never a
  server-global "current client". Keep client and server dimensions separate, and leave missing
  client metadata unknown rather than backfilling from server properties.
- Active-use reports count `client.turn.requested` (deduplicated by command ID), not connections
  (T3 Connect sessions renew hourly).

## Collection boundary and delivery

- Payloads stay strictly to product metadata, closed contract enums, and normalized measurements:
  never attach prompts, file paths, credentials, raw provider payloads, device names, conversation
  IDs, or user-named provider instance IDs. Models in the bundled manifest or a vendor's own
  model list report their catalog slug, with aliases and routed IDs mapped to it. Any other model
  ID can name a user, a deployment, or a local file, so it reports only `custom:<driver>`.
- The sole exception is opt-in `agent.feedback`, which
  [`FeedbackService`](../../apps/server/src/feedback/FeedbackService.ts) scrubs of paths, private
  values, and secret-shaped strings, and only attaches bounded conversation traces when the user
  explicitly previews and sends them. Each report is sent under its own id without `installId` or
  host properties, in a request of its own, so it links to no install or other report; reports sent
  without a preview carry only their categories and the closed code of the tool failure they
  follow. With no install to count, the machine dedupes instead: it sends one such report per
  subject and code a day and keeps repeats local, so a day's reports of a problem count machines.
- A declared tool failure reaches the MCP result as its message alone. Its code is only known where
  the handler fails, so [`ToolFailures.ts`](../../apps/server/src/mcp/ToolFailures.ts) carries it
  to `mcp.tool.invoked` and to feedback; reading it from the result reports `unknown`.
- Delivery ([`AnalyticsService.ts`](../../apps/server/src/telemetry/AnalyticsService.ts)) attaches a
  UUID per event, backs off on failure, and drops batches after bounded retries so a stuck batch
  cannot loop forever.
- Dev-runner servers and servers on CI runners disable telemetry (and relay tracing) by default so
  they do not inflate install counts. CI detection is `isCiEnvironment` in
  [`otelEnvironment.ts`](../../packages/shared/src/otelEnvironment.ts). An explicit
  `T3CODE_TELEMETRY_ENABLED=true` overrides both defaults; a managed policy that denies telemetry
  overrides everything.
