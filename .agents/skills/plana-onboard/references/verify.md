# Evidence for each company

Run the following read-only check once per company in a shell with pipefail. Use the verified membership ID, approved group IDs, base app ID and copy ID from [Executor setup](executor.md). Set `skill` to the absolute path of this skill. Keep tracing off. An approval or failure needs resolution before continuing.

```sh
set -eo pipefail
export EXECUTOR_HOST=https://executor-next.planasolutions.ai
{
  executor apps list --host "$EXECUTOR_HOST"
  executor call tools.executor.groups.list
  jq -n --arg app "${app_id:?}" '{path:{app:$app}}' |
    executor call tools.executor.resourceAccess.app --input-file -
} | jq -se --arg app "$app_id" --arg group "${group_id:?}" --arg dev "${maintainers_id:?}" \
  --arg bot "${bot_member:?}" --arg base "${base_id:?}" -f "${skill:?}/scripts/audience.jq"
```

Compare the returned source with the approved revision. Check the actual role and scoped tool list separately. Verify different organization, bucket, reader, bot, group, copy and scoped connection IDs across A and B. Use only disposable dev companies for negative tests. Never load a customer's source data into a test company.

## Two-company rehearsal

1. Confirm a repeat of provisioning and an Alchemy plan produce no new resources, copies, grant changes or email. Check each company's deployed policy in a member sandbox. The locked Executor URL must have that company's connection and the gateway must be locked on. Check the app list after reconnect.
2. In each bot's scoped OAuth session, discover the business tools. Read a dedicated test case, update its description with a unique marker and read it back. Confirm the other copy's lookup is denied in both directions. Verify the management app, create, copy and install are unavailable. Use only a non-mutating probe with empty arguments. A validation error, missing account, expired grant or billing failure is inconclusive. Record the scope and denial category.
3. In Infisical verify each reader targets a single EU bucket and matching prefix. Check Cloudflare's token policy for bucket item read only. With just that reader in the AWS CLI environment, use `aws s3api list-objects-v2` and `get-object` with that EU endpoint and region `auto`. Own list and download must work. Repeat against the other dev bucket and known key, expecting AccessDenied, in both directions. Never log keys or credentials.
4. In each disposable Daytona sandbox confirm `mountpoint -q` for `/mnt/plana/{files,projects,outputs}` individually. Read a distinct seeded marker and verify source writes fail. Write a new random marker under outputs. Pause and resume, confirm the mounts and repeat with a fresh filename. Ask a real agent to repeat the write separately. Use the copy's discovered files.list and files.presign tools, or the Files page, and compare the downloaded bytes with each marker. Keep signed URLs out of logs. Check project output separately using the project mount in the runbook. Record whether each write used a shell or a model.
5. Refresh each disposable grant through its OAuth client and verify a business read. Revoke only those test grants and confirm the same clients are denied while an independent preview session still works. Clean up disposable sandboxes. Preserve buckets, app data and working grants.

Report configuration, scoped access, file round trips, agent execution and email delivery independently. A maintainer's successful request cannot attest to bot permissions. Keep partial failures visible and resume from the first unverified step.
