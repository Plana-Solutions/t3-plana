# Executor Next and recovery

The [runner](../../../../infra/plana/scripts/provision.ts) manages customer resources on Executor Next. Keep internal Operations, the customer's Executor organization and the Better Auth company ID distinct. Never forward a maintainer session into a sandbox.

## What to check when a step stops

- **Storage** — The protected Alchemy stack is keyed by stage and a digest of the exact company ID. It creates a bucket-only reader and a separate restricted parent. Inspect the plan and token inventory without displaying values. If Alchemy saved the token, resume can finish writing the missing Infisical entry. A named token without corresponding state is ambiguous. Stop for reconciliation. Never rotate or duplicate a credential to clear a blocker.
- **Directory or bot** — Verify the pinned Executor organization and developers group. Check the dedicated plain member, its membership ID and its only group. The runner stores the bot password before native registration. Reuse an existing invitation for that bot only. Never invite a real address to work around an internal bot error.
- **Copy** — The approved running property-base app is copied with its own Git history, empty data and independent deployment. The runner records intent before the copy request and checks the exact source reference and commit afterward. A lost response can be recovered by finding a single matching copy. If only the intent exists, investigate on the host. Do not retry the copy or delete the intent while the outcome is uncertain.
- **Audience or settings** — The only audience groups are the company and maintainers. Inspect the revision before any approved repair. Secret key fields stay private. Check the EU endpoint, bucket and `orgs/<orgId>/` prefix against the reader in `/executor-files`. Never grant the app the parent.
- **Connection or consent** — In Executor Next **Connections**, check that the bot's connection includes the company's copy with project and file reads. Review additional apps, accounts, tools and events against the company's approved access. Keep the shared base, other companies' copies and management tools out of the connection. Run interactively and grant native consent only for the printed connection. Use a distinct grant for each sandbox. Revoke any orphaned verification grant after an interrupted consent flow.
- **Conflict** — Compare the D1 assignment and current group, bot, app, bucket and connection IDs. Never reuse another company's connection, change an existing mapping or overwrite a conflicting app.

After a repair use status, then resume. A successful verification checks the refreshed OAuth grant and live storage access. The [independent rehearsal](verify.md) also tests the customer boundary in both directions.
