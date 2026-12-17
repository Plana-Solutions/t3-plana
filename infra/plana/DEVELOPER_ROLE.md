# Platform access

Alchemy applies the Better Auth Admin plugin schema and the impersonation audit table during
Policy deployment. Deploy Policy before the web client. Existing accounts default to
`user`. A legacy membership label cannot grant inspection. Review any existing grants
before rollout and explicitly assign the corresponding platform roles.

| Better Auth user role | Access                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| user                  | Company access according to membership                                                         |
| developer             | Inspect own sandbox runs                                                                       |
| support               | Look up an account by exact email                                                              |
| pending               | Await verification and assignment without company invitations                                  |
| admin                 | Better Auth user and session administration, customer impersonation and inspection of own runs |

A platform role leaves company membership unchanged. The relay checks inspection at
connection time. Existing credentials and sessions can retain access for up to 12 minutes.
Staff without a company land on the administration screen. Staff with a company can
open it at `/?platform`. Plana Operations in Executor still controls onboarding and
has separate access requirements.

Platform `admin` is separate from company `admin`. Grant it only to trusted operators.
It includes Better Auth's role and password management permissions. Account deletion
still goes through Plana so the relay and sandbox are cleaned up.

Find a customer by email and select **Sign in as customer**. You enter their actual
workspace, including private chats, files, apps and organization settings, with their
permissions. Changes and agent actions are live. The banner identifies the customer.
Choose **Return to my account** before ten minutes elapse or sign in again after expiry.
Plana records the switch in `platformAudit`. Credential changes and platform administration
remain unavailable in the switched session.

Deploy the relay before enabling impersonation in Policy. Impersonated bearer tokens
and the relay access tokens exchanged from them expire within one minute and never
later than the impersonation deadline. Switching back clears local routes and tokens.
Already issued credentials can remain usable until expiry. Ending the session does
not cancel agent work already submitted.

## Cutover and rollback

Before enabling platform roles, record any legacy developer grants. Remove
`PLANA_INTERNAL_ORG_ID` from the stage and deploy the previous Policy with that
setting absent. Verify the internal inspection endpoint denies a legacy developer.
Before rolling back to any build unaware of impersonation, stop new impersonations,
delete sessions with a non-null `impersonatedBy` from the stage's auth database and
verify none remain. An older build could otherwise treat them as customer logins. Rolling back to a version with the old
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
