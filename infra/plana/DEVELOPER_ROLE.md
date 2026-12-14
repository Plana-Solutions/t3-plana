# Developer role

A member of Plana's internal organization may inspect when their roles include `developer`. The
role adds no management rights and sits beside `owner`, `admin` or `member`. The relay reads it live
from `GET /v1/internal/users/:userId/inspection` when granting a connection. After revocation, an
existing connection credential and session can still allow inspection for up to 12 minutes.

Set `PLANA_INTERNAL_ORG_ID` in the stage's Infisical configuration (folder `/`) to the internal
organization's Better Auth ID, then deploy the policy Worker. While it is unset nobody may inspect.

## Grant or revoke

Only maintainers with access to the Cloudflare account can do this. Organization owners and admins
can change company roles. Those changes preserve any existing developer grant. Removing the member
ends eligibility.

Run from `infra/plana` with the same stage's `PLANA_INTERNAL_ORG_ID`, plus `CLOUDFLARE_ACCOUNT_ID`
and a `CLOUDFLARE_API_TOKEN` with D1 edit access, injected securely. Find the database ID of the
stage's `PlanaAuthDb` under D1 in the Cloudflare dashboard. The person must already be a member.

```sh
node scripts/developer-role.ts --database "$database" --email "$email" --action status
node scripts/developer-role.ts --database "$database" --email "$email" --action grant
node scripts/developer-role.ts --database "$database" --email "$email" --action grant --apply
```

`grant` and `revoke` are dry runs without `--apply`. Check `before` and `after`, then apply. Revoke
with `--action revoke`.
