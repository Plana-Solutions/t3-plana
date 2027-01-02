# Plana Fork

Plana runs T3 Code as a hosted product for working on projects through chats, files and apps. Executor owns the organization's records and relationships. T3 owns conversations, navigation and agent execution.

## Product model

Use the [Plana glossary](docs/internals/00_glossary.md#plana) when explaining the product. The [fork invariants](.grafts/plana/graft.md#invariants) identify tested behavior.

- **Creating a project.** Start with a blank project. Users do not choose a project type or template.
- **Project access.** For now, every member of an organization can see all its projects from creation. Executor records and project files share that boundary. There is no per-project sharing choice.
- **Chat privacy.** Chats are private by default, including chats inside a project. Colleagues can see a chat only when its owner explicitly shares it.
- **Shared chats.** Extend [T3 guest links](docs/user/guest-links.md) so invited colleagues have persistent access through their organization accounts and can find the chat in the sidebar. Keep one live conversation in the owner's sandbox. Guests see the conversation, live progress and user-facing results. Sharing never grants access to developer diagnostics, even when the owner can inspect a run. The owner approves or dismisses each proposed message before it runs.
- **Developer access.** Better Auth platform roles are independent of company membership. Developers and platform admins can inspect their own runs. Staff without a company sign in without starting a sandbox. Platform admins can sign in as a customer for ten minutes with that customer’s workspace permissions. Plana logs the switch and displays a return button. Company roles govern company administration. They cannot grant inspection. Customer chat responses show progress and actionable approvals while omitting reasoning summaries, command output and technical errors. Zen controls presentation.
- **File visibility.** Everyone in the organization can upload and read files. Uploads preserve existing originals and skip duplicate paths. Members can read project files, including outputs an agent saves to a project from a private chat. A file attached only to a private chat stays private.
- **Projects and chats.** Opening a project starts at an empty project chat so moving from a property into a project feels distinct. Nothing runs until the user sends a message. When the property app supports a compact project page, it shows populated project sections below the empty composer. Project editing lives in the sidebar menu so administrative controls stay out of the chat. The host owns navigation to the available app pages from the main chat. Starting a chat inside a project links the chat to that project. Outside a project you can ask about any accessible property. A heating project can span Fålhagen 12:3 and Kungsängen 25:1, so its chats belong to the project even when a question concerns only one property.
- **Municipal cases.** Municipal Dev starts a linked assessment chat when a building permit case is created. Opening the case resumes its assessment chat when available. New chat starts a separate conversation. Executor stores each completed assessment with the case for the organization. New assessment starts a separate review using the current case documents. Retries reuse the same record. Follow-up messages remain private.
- **Properties.** Opening a property keeps the current sidebar. Its standalone MCP page shows details, files and linked projects without a separate chat history. Adding a property to a message supplies context for that question.
- **Workspaces.** Each person has a [separate sandbox](docs/operations/06_plana-auth.md#terms). Keep T3 workspaces hidden. A linked workspace can provide skills and instructions without asking the user to classify their project. Creating a project or property never requires creating a workspace for that record.
- **Project identity.** Within an organization, the Executor app, desk and case key together identify a Plana project. Bygglov and Förvärv can each have a case numbered 7.

## Product boundaries

- **Keep T3 independent of the business domain.** Would this interaction still make sense if an accounting app replaced the property app? T3 owns navigation, conversations, agent execution and common controls. Executor apps own records, relationships, validation and domain-specific pages. Expose a business operation once so the sidebar, app pages and agents can invoke it consistently. Adding a compatible app should require no T3 code change or redeployment.
- **Context.** A project chat identifies its project from the first turn. Never guess from recent activity. For an explicit attachment, the MCP app defines the selection's meaning. T3 shows a removable chip and keeps navigation metadata separate from model input. The agent chooses what to retrieve through Executor.
- **Organization apps.** Each organization gets its own base app copy, group and bot shared by its members. Members can use the apps provided to them. Creating or installing new apps through chat is deferred to a later rollout. Keep app management access with maintainers in the meantime. Maintainers use Executor's upstream Effect-based Apps v2 authoring skill for extensions. An app can expose a persistent Apps entry through the [MCP page contract](docs/operations/07_plana-mcp-apps.md) without a new T3 integration.
- **Files.** Organizations can bring in existing folders before creating any property or project. Use a separate R2 bucket per organization and stage so a reader key cannot list another organization’s files. Preserve readable paths. People browse through Executor and agents use the Daytona filesystem to access the same R2 objects. Agents have read-only access to `files/` and write results under `outputs/`. Executor owns the relationships inferred from the files.

## Open decisions

Before letting members create apps, decide separately who can install a private app and who can publish it externally.

## Changing product decisions

The product owner approves changes to this model. When an explicit decision supersedes an earlier one, replace the affected rule here and retain the reason. Update the shared glossary when the meaning of a term changes. A research recommendation or a current implementation alone cannot settle a product question. If approvals conflict, flag the specific conflict. Track unfinished work in issues. Once a behavior has a test, record the guarantee and its proof in Graft.

## Fork architecture: thin seams, isolated modules

1. **Reuse upstream first.** Build on upstream primitives (managed policy, settings locks, MCP app frame, relay, `vp`, `client-runtime`) instead of parallel implementations.
   For dashboard buttons, use `outline` to open a workflow, `ghost` for secondary actions like reload, and the filled default for confirmation. Use `destructive` for irreversible actions.
2. **Extend upstream directly for missing capabilities.** When upstream lacks a hook, flag, or seam, add a clean, idiomatic extension directly in the fork rather than layering wrapper scripts or monkey-patches around it.
3. **Isolate Plana product code.** Put Plana-specific UI, domain logic, and infrastructure in fork-owned paths (`apps/web/src/plana/`, `packages/sandbox-core/`, `packages/shared/src/plana*`, `infra/plana/`, `infra/executor/`) and wire them into upstream through the smallest possible seam. Files that exist only in the fork never conflict on sync.
4. **No polling, retries, or timers in React components—put lifecycle orchestration in `packages/client-runtime`.**
5. **A `t3code/no-unreasoned-state-sync` disable in fork code without a named runtime owner service is a smell.**

## Platform-native & single source of truth

- **Use dependencies natively.** Reach for built-in capabilities of Effect, Alchemy (`@alchemy.run/*`), Infisical, Daytona, and Cloudflare before writing custom glue or scripts.
- **Keep one source of truth.** Derive state, config, and secrets from their authoritative owner (Infisical for env/secrets, managed policy for org UI/settings, relay/Daytona for sandbox identity) rather than shadow files or hand-synced copies.

## Fork invariants & upstream sync

- Read [.grafts/plana/graft.md](.grafts/plana/graft.md) for fork scope, invariants, proof tests, anchor map, and upstream sync rules.
- Read [docs/operations/07_plana-mcp-apps.md](docs/operations/07_plana-mcp-apps.md) for the cross-repo contract when authoring Executor MCP apps (sidebar `list_items`, in-place `ui/notifications/tool-result` updates, and `McpServer.event` live refresh).
- Before finishing fork changes, verify affected invariants in `.grafts/plana/graft.md` and run `vp run check:changed`.
