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

A preview reads a customer’s email, company ID and membership role under the staff
member’s own session. Policy records the actor, target and time in `platformAudit` before
returning the snapshot. It issues no customer session or workspace credentials. The
dashboard clears the snapshot after ten minutes or when you select **End preview**.

## Cutover and rollback

Before enabling platform roles, record any legacy developer grants. Remove
`PLANA_INTERNAL_ORG_ID` from the stage and deploy the previous Policy with that
setting absent. Verify the internal inspection endpoint denies a legacy developer.
Keep this build as the rollback target. Rolling back to a version with the old
organization ID can restore revoked inspection through stale membership roles.
After deploying the new Policy, explicitly assign verified staff their platform roles.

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
account with the `pending` role and sends no email. This role grants no permissions and
blocks company invitations throughout setup. The person uses **Forgot password**
on the sign-in page to verify the address and choose a password. Assign a role only
after verification. Use `--action user --apply` to revoke platform privileges and allow
company invitations again. For staff who need a company, establish membership before
assigning a platform role.
