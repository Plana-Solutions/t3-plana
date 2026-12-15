# Platform access

Alchemy applies the Better Auth Admin plugin schema and the preview audit table during
Policy deployment. Deploy Policy before the web client. Existing accounts default to
`user`. A legacy membership label cannot grant inspection. Review any existing grants
before rollout and explicitly assign the corresponding platform roles.

| Better Auth user role | Access                                                            |
| --------------------- | ----------------------------------------------------------------- |
| user                  | Company access according to membership                            |
| developer             | Inspect own sandbox runs                                          |
| support               | Look up an account by exact email                                 |
| superadmin            | Look up accounts, preview a customer account and inspect own runs |

A platform role leaves company membership unchanged. The relay checks inspection at
connection time. Existing credentials and sessions can retain access for up to 12 minutes.
Staff without a company land on the administration screen. Staff with a company can
open it at `/?platform`. Plana Operations in Executor still controls onboarding and
has separate access requirements.

A preview uses Better Auth impersonation for up to ten minutes. It shows account and
membership details. Policy blocks workspace credentials, chats, files and account
changes. The `platformAudit` table records actor and target IDs on creation and removal.
Expiration may precede removal. Use **End preview** to return to the original session.

## Assign or revoke access

Run from `infra/plana` with the stage's PlanaAuthDb ID, `CLOUDFLARE_ACCOUNT_ID` and
a securely injected `CLOUDFLARE_API_TOKEN` with D1 edit access. The tool defaults to
a dry run. Verify the database, email and resulting role before applying.

```sh
node scripts/platform-role.ts --database "$database" --email "$email" --action status
node scripts/platform-role.ts --database "$database" --email "$email" --action developer
node scripts/platform-role.ts --database "$database" --email "$email" --action developer --apply
```

For a new staff account, use `--action create` first. Applying creates an unverified
user without a password or company and sends no email. The person uses **Forgot password**
on the sign-in page to verify the address and choose a password. Assign a role only
after verification. Use `--action user --apply` to revoke platform privileges.
