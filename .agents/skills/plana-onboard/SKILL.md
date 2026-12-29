---
name: plana-onboard
description: Plan, provision, resume or verify a company in hosted Plana as a maintainer. Use for first-owner setup and customer isolation checks. Routine staff changes belong in Settings → Organization.
---

# Onboard a Plana company

Use a trusted maintainer machine and read [PLANA.md](../../../PLANA.md) and [the runbook](../../../docs/operations/06_plana-auth.md#set-up-provisioning-for-a-stage). Search Executor first for connected services. Keep this skill and all provisioning access outside customer environments.

## Identify the company

Confirm the stage, exact name, slug, base app, known Better Auth ID and authorized action. For Municipality Base, add `--base-app municipality --municipality-code 0181` to both start calls, replacing 0181 with the approved four-digit code. Property Base is the default. The selection is fixed at first setup. Default to read-only status. Use private Plana Operations on the internal host. Check its configured stage before any change. Never assume a dev request authorizes production work.

The CLI fallback runs from `infra/plana` with securely injected `PLANA_POLICY_URL` and `PLANA_AUTH_SETUP_TOKEN`. Set `stage` and `customer` (for example `dev` and `acme=Acme AB`). Keep tracing off.

```sh
plana_customer_setup() {
  node scripts/auth-setup.ts --stage "${stage:?}" --customer "${customer:?}" "$@"
}
plana_customer_setup --action start
```

This dry run writes nothing. A missing ID means the organization is new. A 404 can mean a missing setup token or an old Worker. Resolve it before proceeding.

## Start and resume

1. Start only with authorization. Use Operations or `plana_customer_setup --action start --apply`. Save the returned ID as `org` and pin it on all later calls. If the ID is known, include `--org "$org"` even on start. Repeating start must reuse the organization without inviting anyone. Never edit shared maps or deploy Policy to add a customer.
2. The Policy Worker's Cloudflare Effect Workflow runs `storage` and `executor` automatically, then prepares bot consent. The app generates its file identity automatically. Follow [Executor setup and recovery](references/executor.md).
3. The workflow sets `blocked: "consent"` with a `consentUrl`. Open that URL in a private browser signed in as the dedicated bot, verify the company and connection, approve, then submit the loopback redirect with `plana_customer_setup --action consent --org "$org" --apply` (or Operations). Keep the callback URL out of chat and logs.
4. Check `plana_customer_setup --action status --org "$org"`. Inspect the generation, step and blocker. A file assignment and an Executor ID alone do not prove readiness. Resolve any blocker and use `--action resume --org "$org" --apply`. A ready company can be checked again with `--action verify --org "$org" --apply`.
5. Run [the isolation checks](references/verify.md) with disposable dev companies. Report what ran independently of configuration. Defer first-login and employee checks until authorized. Preserve all working credentials, copies and storage.

Keep a private record of the stage, ID, slug, resource references, source revision, generation and outcomes. Never record passwords, tokens, signed URLs, consent callbacks or invitation links.

## Invite only when requested

Check the owner email against the approved target. Require a ready run, enabled email, correct sender, templates and dashboard link origin. Inspect the dry run first.

```sh
plana_customer_setup --org "$org" --action invite --admin "${owner:?}"
```

Only add `--apply` for an explicitly authorized first invitation to an absent owner. A pending owner may already have received mail. Check delivery before an explicitly requested resend using `--action resend`. An active owner needs no link. Never use onboarding to promote an employee or change an owner. Admins manage employees in Settings → Organization.
