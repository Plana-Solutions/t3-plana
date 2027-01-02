# Plana: Building Executor MCP Apps

Plana renders Executor apps as standalone pages in the sidebar using the **MCP Apps** standard (`ui://` resources rendered on upstream's `McpAppFrame`, backed by [McpAppPages.ts](../../apps/server/src/mcpApps/McpAppPages.ts) and [McpAppEvents.ts](../../apps/server/src/mcpApps/McpAppEvents.ts)).

Follow this contract when authoring an Executor app (`EXECUTOR_APPS_PLATFORM=true` / `apps` 2) so it integrates with Plana's sidebar, theme, and live auto-refresh.

## 1. Expose a page tool and `ui://` resource

- Attach `_meta: { ui: { resourceUri: "ui://<app>/<page>.html" } }` to each page tool, and serve that `ui://` resource with MIME type `text/html;profile=mcp-app`.
- Leave `_meta.ui.visibility` unset (or include `"model"`) for tools Plana may open as pages; use `visibility: ["app"]` for helper/mutation tools only the page itself calls.
- Any page tool with **no required input parameters** automatically appears as a top-level entry in the sidebar **Apps** section.

### Opening an app for one project

A page tool that takes `project: { app, desk, key }` is the app's **project page**. Plana lists it as the app's `projectTool` (the full tool name, for example `cases.show_case`) and opens it with `arguments: { project }`. Plana only offers it when:

- the tool has a UI resource and is visible to the model;
- `inputSchema.properties.project` is an object with string `app`, `desk` and `key` properties, none restricted by `enum` or `const`, and any `required` entry inside `project` is one of those three;
- nothing but `project` is in the tool's top-level `required` list.

A page with no other arguments still appears in the Apps section when `project` is optional. When `project` is required, the page is project-only and the app appears with no global entry. If several tools qualify, the first by name wins. Hidden apps have no `projectTool`.

For Arbetsdokument, enable project support on `artifacts.library` only after `artifacts.save_answer` accepts the same optional `project` argument and stores it for filtering. Executor can expose the save tool through its gateway without listing its input schema. Verify both a project save and an unlinked save before rollout.

### Showing the compact project page in chat

The property app can opt in by returning `supportsCompactView: true` from `cases.get`.
Enable this only after the read-only `show_case` tool and its UI resource support
`{ desk, key, presentation: "compact" }`. Omit the argument for the ordinary full page.
The host checks that the result echoes `presentation: "compact"` and the requested
`case.desk` and `case.key` before mounting the frame. Report the content height with
`ui/notifications/size-changed` and use the page links below for navigation.

The host replaces the project overview shortcut with this page below the empty
composer. To enable the sidebar project editor, return `body` and `projectDetails`
(`revision`, `lead`, `start`, `end`) from `cases.get`. Apply changed fields together in
`cases.update` and check the plan revision before updating lead or dates. Without
`projectDetails`, the menu continues to offer rename.
The app owns the summary. Include only files, properties and working documents linked
to the current project. Omit unavailable sections. Verify with two projects and an
unlinked document before turning on the compact view for an organization.

### Navigating between records

For a record change in a standalone page, send `ui/open-link` with the app's resource URI and a fragment such as `#page=show_case&desk=general&key=4`. Encode string arguments with `URLSearchParams`. Plana accepts the named page only on the current visible app and matching resource. This keeps the browser URL, sidebar and project actions together. Rendering a different project inside the frame alone leaves the host on the previous project. Existing `#row=` links still resolve through the catalog.

### Previewing project files

When the host advertises `hostCapabilities.experimental["plana/project-file-preview"]`,
`show_case` and project-scoped `show_files` can open a file from a user click. Send
`ui/open-link` with the same `#page=show_case&desk=general&key=4` fragment and add
`fileKey` and `fileName` through `URLSearchParams`. Use the object key from the listing.
The host checks the active project and requests fresh access through `files.presign`.
Keep signed URLs out of navigation and model context. For hosts without this capability,
the app can still request a download link.

### Municipal case creation

A municipal app advertises read-only `properties.suggest` and `properties.resolve` pages alongside its read-only `overview` and project-aware `show_case`. The managed overview can open `ui://plana/new-case` on a user click when the host advertises
`plana/new-case`. The sidebar opens the same form. Plana uploads files on submission and
passes the draft ID and stored file references to the app. Executor validates the parcel and
owns duplicate handling. File bytes and storage credentials stay outside the iframe.

### Rendering Markdown in a page

When `ui/initialize` advertises `hostCapabilities.experimental["plana/render-markdown"]`,
send `plana/render-markdown` with `{ text }` to render up to 65,536 UTF-16 code units.
The web and desktop hosts return `{ html }` using T3's Markdown renderer. The fragment
omits raw HTML and replaces images with their alt text. Handle clicks on its HTTP(S)
links with `ui/open-link`. Keep the original text for editing and show it as plain text
if the capability is absent or the request fails. Discard replies for replaced views.

The dashboard and Executor apps ship separately. Deploy the host first and verify
the capability on the target dashboard before switching an app to host rendering.
An older dashboard will show the Markdown source, including link syntax.

### Test a host change on the staging dashboard

The staging dashboard keeps the existing `plana-dashboard-web-dev` Worker and the
Alchemy `dev` stacks for policy, relay and sandbox wake. Switching those stacks to
`--stage staging` would create new resources without the existing accounts and workspaces.
Only the web Wrangler environment is named `staging`. Version uploads
and deployments leave domain triggers unchanged. Cloudflare must route
`staging.dashboard.planasolutions.ai/api/plana-auth/*` to `plana-policy-api-dev` ahead of
the static site. This route is managed outside the repo. If it disappears, add
the pattern above as a Worker route for `plana-policy-api-dev` in the Cloudflare
dashboard for the `planasolutions.ai` zone. Keep the dashboard's custom domain
on the static Worker. Keep `dashboard-dev.planasolutions.ai` attached to the same
static Worker. A Cloudflare Single Redirect on that host sends GET and HEAD requests to staging with the original path and query. In Infisical dev, set `PLANA_AUTH_BASE_URL` in `/`,
`PLANA_AUTH_ISSUER` in `/relay`, and `T3CODE_HOSTED_APP_URL` in `/sandbox-wake`
to `https://staging.dashboard.planasolutions.ai`. The hosted policy stack uses
`/braintrust` from Infisical staging. Local development retains dev credentials.

Run this in Bash at the repo root in a clean checkout without local env files.
Vite embeds service URLs at build time. Keep `--env staging` on both Wrangler commands
because the default target is production. The signing key check rejects the static
site's HTML fallback if the auth route is missing.

```bash
(
  set -e
  tag=$(git rev-parse --short=12 HEAD)
  changes=$(git status --porcelain)
  if [ -n "$changes" ]; then echo "Use a clean checkout before tagging the build" >&2; exit 1; fi
  for file in .env .env.local apps/web/.env apps/web/.env.local apps/web/.env.production apps/web/.env.production.local; do
    if [ -f "$file" ]; then echo "Use a clean checkout without $file" >&2; exit 1; fi
  done
  unset APP_VERSION "${!VITE_@}" "${!T3CODE_@}" "${!EXPO_PUBLIC_@}" "${!PLANA_@}"
  export NODE_ENV=production
  export VITE_HOSTED_APP_URL=https://staging.dashboard.planasolutions.ai
  export VITE_PLANA_AUTH_URL="$VITE_HOSTED_APP_URL"
  export VITE_PLANA_POLICY_URL=https://plana-policy-api-dev.plana-marketing-site.workers.dev
  export T3CODE_RELAY_URL=https://relay-dev.planasolutions.ai
  node --input-type=module -e '
    const res = await fetch(process.env.VITE_PLANA_AUTH_URL + "/api/plana-auth/jwks")
    const { keys } = await res.json().catch(() => ({}))
    if (!res.ok || !Array.isArray(keys) || !keys.length) throw Error("Check staging auth routing")
  '
  vp run --filter @t3tools/web build
  node scripts/apply-web-brand-assets.ts --channel latest
  cd apps/web
  vp dlx wrangler@4.165.0 versions upload --env staging --tag "$tag" --message "$tag"
)
```

After a successful upload, use the version ID it printed. Run from the repo root.

```sh
(cd apps/web && vp dlx wrangler@4.165.0 versions deploy "<uploaded-version-id>@100%" --env staging --yes)
```

For Markdown changes, check that `**Status** [Report](https://example.org/)` in a standalone app page
shows bold text and a clickable link. Reopen the editor to verify the source is intact.

### Attaching the current selection

Maintainers use [Executor Apps v2](https://github.com/UsefulSoftwareCo/executor/blob/6b94a18563b3bece3f81e94ea87c6583a486217e/packages/apps-next/skills/app-authoring/SKILL.md) with their own authorized connection. Standalone pages publish a named JSON object through `ui/update-model-context`. Opening a chat snapshots that selection into a removable attachment. The chip reopens the page, while the agent receives the selection and the app slug. No property link is stored on the thread. When the host advertises `plana/chat-about`, a page can put `inlineChat: true` in its `plana/page` metadata and open `ui://plana/chat-about` on click. This moves the chat action into the page and uses the same selected record.

## 2. Populate sidebar rows with `<app-slug>.list_items`

A hosted catalog can supply apps and chats without a property provider. Plana still recognizes the original project and property pages for project-specific chat navigation. On that provider, ordinary `show_case` and `show_property` rows already appear in Projects and Properties. The `show_property` create action also appears in Properties. Other rows and actions use the Apps menu.

To list dynamic records in Plana's sidebar (for example, individual _fastigheter_), expose a `list_items` tool on the app returning:

```json
{
  "items": [
    {
      "id": "fastighet-1",
      "title": "Storgatan 12",
      "subtitle": "Stockholm",
      "tool": "show_property",
      "arguments": { "id": "fastighet-1" }
    }
  ]
}
```

Clicking a row opens `tool` with `arguments` inside the running page frame. Give each row a stable ID unique within the app, including action rows. Name the page without the installed app slug.

### Collections and creation

In the generic Apps menu, add `collection` to group rows under an app-supplied heading. T3 preserves the first appearance of each group and the order within each group. Rows without a heading stay together. For example, a contacts app can return a creation row even before it has contacts.

```json
{
  "items": [
    {
      "id": "new",
      "collection": "Contacts",
      "action": "create",
      "title": "New contact",
      "tool": "contact",
      "arguments": { "mode": "create" }
    },
    {
      "id": "ada",
      "collection": "Contacts",
      "title": "Ada",
      "tool": "contact",
      "arguments": { "id": "ada" }
    }
  ]
}
```

A `create` row opens a form. Its target must be a model-visible, app-callable page of the same app with `readOnlyHint: true`. Opening or refreshing the page must never create a record. On submission, call the same app operation that agents use. Keep validation and duplicate handling there. Return updated rows on the next `list_items` call. Existing clients display the action as an ordinary page link.

### Property lifecycle

Publish a `create` row targeting `show_property` to open the app's creation form from
the Properties section. Older apps get a title-only creation dialog. The app owns
registry search, duplicate checks and folder assignment.

On the `new_property` page, hosts advertising `plana/create-result` can open the
saved record when `properties.create` returns a nonempty `title` and matching
nonempty `id` and `pageLink.arguments.id`. To offer uploads before opening the
record, also return `uploadAfterCreate: true` and the assigned `sourceFolder`.
Retries resume on that record. Cancelling stops further uploads and keeps saved
files eligible for indexing.

Before rendering previews, the browser calls `files.categorize` with an empty
`items` array. The app returns `{ "items": [], "configured": false }` when Decision
is unavailable by configuration. Set `AZURE_DECISION_ENDPOINT` and the secret
`AZURE_DECISION_API_KEY` in Executor to enable it. Older apps may omit `configured`.
The app owns classification retries and returns saved `{ key, category }` pairs.
Only newly committed categories emit `files.changed`.

Property apps can advertise `supportsPropertyUpdates` on `properties.list`. An explicit
false disables the actions. For older apps, Plana treats a boolean `archived` on list
records as the lifecycle contract. Omit it for read-only lists without update support.

- `properties.update({ id, title })` renames an existing property without changing its ID.
- `properties.update({ id, archived })` archives or restores it without deleting files or project links.
- `properties.list({ includeArchived: true })` returns both active and archived records with
  their archive state, including on subsequent pages. The default list excludes archived records.

## 3. Support in-place updates (`ui/notifications/tool-result`)

Plana keeps visited app frames mounted and pushes fresh data without reloading the iframe—both when switching sidebar rows and on live auto-refresh.

- Always listen for repeated `ui/notifications/tool-input` and `ui/notifications/tool-result` messages over `postMessage` and re-render from `params.structuredContent` (do not assume they arrive only once at load).
- When calling tools from inside the page (`tools/call`), prefix tool names with `<app-slug>.<tool>` (derived from `hostContext.toolInfo.tool.name` in the `ui/initialize` response if the page shouldn't hardcode its slug).
- Use the host-injected CSS variables rather than hardcoding colors or fonts so the app automatically matches the organization's Plana theme and light/dark mode.
- Use the host's `button[data-variant]` styles. Choose `outline` for actions that open a workflow, `ghost` for secondary actions like reload, and `primary` for the final confirmation. Keep destructive actions distinct.
- Property template copies share the [Plana page stylesheet](../../apps/web/src/plana/mcpPage.css). Keep the template's semantic classes stable across copies. Change shared spacing, typography and row layouts there, and check the published MCP resource against the stylesheet when changing markup. The frame reuses one stylesheet per document, so replacement tool results and theme changes must reuse the same structure and CSS variables.

## 4. Live auto-refresh

- **In-app clicks and agent edits** refresh the affected app’s sidebar rows. Agent edits and edits inside a project page also refresh the active page and mark other visited pages of that app stale. The sidebar uses the project page result for its header. Executor discovery (`search`, `describe`, `skills`) leaves pages alone. Calls with an unknown scope, mixed-app batches and `execute` refresh all apps.
- **Installing or changing apps:** while a user has Plana open, T3 holds one `subscriptions/listen` stream open to Executor and re-lists the sidebar when the server sends `notifications/tools/list_changed` (a burst counts once). It needs no public URL and makes no polling calls. Open pages keep their data. If the stream drops, T3 reconnects after 15 seconds and re-lists once for anything missed. A server that answers `subscriptions/listen` with "method not found" is asked once per connection, then left alone.
- **External changes (webhooks, cron jobs, teammates)** refresh the sidebar and active page. Emit an `McpServer.event` inside the app's write transaction. By default T3 subscribes to `executor.app_event` while a client is connected and unsubscribes when the last one leaves.

### Enrich a property after creation

In managed Plana, set `PROPERTY_ENRICHMENT=on` in the installed Property Base app to return `enrichPropertyId` when `properties.create` or `cases.linkProperties` creates a property. The web client starts a private turn in the creator's scratch project with the new property attached. The turn respects the creator's runtime mode. When approval is required, the notification links to the private thread. The app's `enrich-property` skill saves shared facts and the cover. Give the creator access to organization files and the stage's registry integration.

The launch happens on a confirmed UI result. Cancelling an upload closes the dialog
immediately. Enrichment waits for classification of already saved files. Return the property's
`modelContext` to supply the skill's selection. Linking an existing property, editing,
reading and receiving a refresh do not launch a turn. For imports or direct tool
calls, ask the agent to run the skill explicitly.

### Project chat shortcuts

An app can return `chatShortcuts` on a case. Each item supplies a nonempty `label`
and a `modelContext` JSON object up to 16 KiB. The host ignores malformed shortcuts and keeps the
project available. A click submits the app context through the normal composer
in an empty project draft. Opening the project alone never sends a turn.

### Registry lookup

Provisioning sets `PLANA_POLICY_STAGE` on new copies that declare this setting.
When upgrading an existing copy manually, set it to the **Policy Worker's Alchemy
stage** before enabling the new version. The hosted staging dashboard uses `dev`,
production uses `prod`, and only a separate Policy stack deployed with
`--stage staging` uses `staging`. File requests also use this setting.

For native registry lookup, link the app-level Lantmäteriet OAuth account in
Executor. Use `lantmateriet-ver` in dev and staging and `lantmateriet` in production.
Set `PROPERTY_LOOKUP_PROVIDER=executor` and `PROPERTY_LOOKUP=on`, then verify
both address and designation searches. Leave lookup off for free-text creation.

The default `policy` provider keeps signed lookups working for existing deployments.
Set `PLANA_PROPERTY_LOOKUP_APP` to a comma-separated list of provisioned property app IDs and configure `LANTMATERIET_VER_CLIENT_ID` and `LANTMATERIET_VER_CLIENT_SECRET` on the policy worker (omit `_VER` in production).

## 5. Keep cases that T3 lists as issues

T3's Issues page reads cases from any Executor app that has the tools below, through the same Executor connection the sidebar uses. Nothing is registered: T3 finds the app by its tool names, so the names and shapes are the contract. The reader is [ExecutorIssueTracker.ts](../../packages/issue-tracker-executor/src/server/ExecutorIssueTracker.ts); its schemas are the exact fields.

- **Required:** `desks.list` (the desks a T3 Project can be linked to, `{ items: [{ key, name }] }`), `cases.list` and `cases.get`. An app without all three is not a tracker.
- **Optional, each gating its own action:** `cases.create`, `cases.update`, `cases.setState`, `cases.comment`, `cases.candidates` (labels and assignee names to offer).
- A case names its `desk`, its `state` (`{ name, category: "open" | "closed", closeReason? }`) and people as plain names. `cases.get` also returns `states` (every state it can move to, in order), all `comments`, and `events`.
- Keep `key` a string and give dates as ISO 8601. An optional field may be left out or `null`.
- An app that supplies Plana's project pages must also provide `cases.update`: the project sidebar always offers Rename.
- These tools work in today's app format (`defineApp`) as well as apps 2. T3 calls them through Executor's `call` tool, not by name.

Settings → Source control & issues → Executor links a **T3 Project** (workspace) to a desk. Each **Plana project** is a case in a desk. New case chats run in the uniquely bound workspace for that desk. A primary binding takes precedence over additional scopes. Unbound desks and chats outside a case use the scratch workspace. Resolve conflicting bindings in Settings. See the [Plana glossary](../internals/00_glossary.md#plana). There is no API key to enter. An app the user hid from the sidebar is not read.

Executor does not tell an app who is calling, so a case filed or commented on from T3's Issues page has no author unless the tool input carries one. Agents pass their user's name as `actor`.

## 6. Assessment receipts

An Executor page can report a completed assessment through `<app>.assessments.save` and
a confirmed outcome through `<app>.assessments.recordOutcome`. Return the receipt in
`structuredContent` only after committing the change. Never echo a proposed change as a receipt.
A reply, a case state change and a page refresh do not establish an assessment outcome.

Both results include `desk`, `key` (the case key), a stable `assessmentId`, a positive integer
`revision` and `persisted: true`. Keep the same revision on retries. Increment it on changes.
When the exact originating question in the current workspace is known, include
`sourceQuestion: { threadId, messageId }`. The server hashes these identifiers before enqueueing.
Omit that link if the question is unknown or belongs to a different owner.

A confirmed outcome additionally requires `confirmed: true` and an `outcome` snapshot with
at least one supported measurement. Send calendar dates as YYYY-MM-DD and active time as
whole minutes. Send the full confirmed snapshot on updates. See the [receipt schemas](../../apps/server/src/telemetry/PlanaAnalytics.ts)
for the allowed fields and municipal review values. Do not send tenant details or notes.
