---
name: test-t3-app
description: Test T3 Code's web and desktop UI through its built-in Browser panel against isolated development state. Use for browser verification, browser pairing recovery, and test fixtures. Use test-t3-mobile for native mobile verification.
---

# Test T3 web and desktop

Use T3's built-in Browser panel for verification. Follow the recovery steps
below before declaring it unavailable. Do not install or switch to another
automation system. For native mobile testing, use
[test-t3-mobile](../test-t3-mobile/SKILL.md).

## Start the app

For Plana, use `vp run dev:hosted --agent` from the current worktree. Only the web
client and the worktree Executor run locally. Use the dev account and confirm
the sandbox belongs to this worktree before editing data. Report missing
hosted prerequisites. Never start a local backend, Electron or Docker, pair
a local server, copy a live database or fall back to shared apps.

## Drive agent turns for free

Use Replay (dev) in the hosted development sandbox for UI verification.
Choose its showcase model to exercise streaming, tool calls and approvals.
If Replay is missing, verify the dev package before trying a paid provider.

## Use the Browser panel

Call `preview_status`. If no tab can be automated, call `preview_open`, including
when status reports `available: false` or `tabId: null`. Status can report
unavailable simply because no tab exists yet; opening a tab needs no user action.
Stop verification and explain the blocker only if the tools are absent or
`preview_open` reports unavailable or fails.

Open the printed loopback URL directly in a fresh browser tab. The first navigation signs in with a 30-minute test session. Use `--role member` to test non-admin access. Restart for another session. Never use a personal login for an agent test.
Use approved test recipients only. Never paste credentials into chat.

## Verify and retain

Exercise the affected flow and capture the state that proves it works. Actually
look at the rendered result and think as a user using the feature—check layout,
visual hierarchy, alignment, and end-to-end flow—and iterate on anything that
feels awkward or unfinished until you are satisfied before handing back. Keep
the server, state, and panel available while the user inspects or iterates.
An assistant turn ending is not teardown. Stop only processes you started,
using retained terminal sessions or captured PIDs.

For sharing use `vp run dev:hosted:share` and give the user the printed
tailnet HTTPS URL. Each browser signs in separately.
