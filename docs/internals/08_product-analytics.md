# Product analytics

The server owns analytics delivery, opt-out, and identity for every connected client. Clients never
load an analytics browser SDK, and visiting hosted web without an authenticated connection does not
count as product use.

## Hosted Plana

A Plana sandbox can outlive an organization switch. Its creation labels and cached policy cannot
establish current membership. The authenticated relay policy response supplies the PostHog EU
project token and hashed owner and organization IDs, even on a 304. Only a live, accepted response
enables delivery. A failed refresh keeps policy enforcement but suspends analytics. Losing or
changing the binding permanently invalidates pending events and retries, even if the same IDs
return. Both authentication and a ready catalog can precede the first live binding. The socket
waits for that binding independently of policy document changes, then records authentication
before readiness, once each.

[PlanaAnalytics](../../apps/server/src/telemetry/PlanaAnalytics.ts) projects a closed set of
workspace events into the existing queue. The sandbox owner hash is the PostHog distinct ID.
The organization hash is an event property. Verified provisioning can also supply a report ID.
It travels with the live membership on both 200 and 304 responses. A change invalidates pending
events. The report ID selects a report and never grants access to the organization. A connection measures workspace authentication,
including reconnections, and cannot measure failed sign-ins or identify individual guests.
The dashboard feedback form sends the submitted message, category, page kind and app
version with the live hosted identity. Selecting an answer adds a hashed answer reference.
The preview stays in the browser. When the server can match that thread and run in its recent
trace history and its root span has been exported successfully, it adds the trace ID and forwards the comment to Braintrust after PostHog accepts
it. A missing trace or failed Braintrust write leaves the PostHog submission intact. It bypasses the retry queue so the user sees whether
PostHog accepted the request and a failed draft stays in the form. Never attach a raw URL,
chat transcript or file contents. Anonymous agent feedback stays local. The install-based rules below apply to standard T3 ingestion.

Page visits follow successful navigation. Opening a page can reuse a cached frame, and automatic
refreshes can load one without a visit. The client reports the visible page kind and, for cases,
only the project reference. The server applies the same consent and pseudonymization as for writes.

Hosted rows carry `schema_version`. Bump it when a field changes meaning. Join submissions to
settled runs by `question_id` and count each `run_id` once. Steering can add messages to an
existing run. Only the starting question owns its cost. Projects use the organization, Executor
app, desk and case key. Omit the project on ambiguous links. Never join by proximity in time.
A run that starts without a binding or settles under another membership is excluded.

Cost is a main-agent USD estimate at the cached public model rates. Each observed root turn
contributes once, including continuations. Cache reads and writes are part of input, and reasoning
is part of output. Missing cache breakdowns use ordinary input rates. A turn that exceeds a
per-request pricing threshold stays unpriced because it can combine multiple requests. Unpriced
runs carry no amount. Report pricing coverage alongside spend. Child work, negotiated rates and invoices
are outside this measure. Count saved assessments by distinct `assessment_id` and use the highest
confirmed revision for each outcome. [Executor receipts](../operations/07_plana-mcp-apps.md#6-assessment-receipts)
are the only evidence of those outcomes.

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
