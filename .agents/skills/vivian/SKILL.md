---
name: vivian
description: Use the Value Brand CLI to check a signed-in user's groups, plans, skills, model permissions, search and MCP availability, and inspect a specific assistant run.
---

# Vivian personal assistant

Run `pnpm vivian --help` from the repository root. Read JSON on stdout. A nonzero exit means the operation failed or the assistant reply stopped. Keep credentials out of command arguments, transcripts and saved examples.

## Connect

Use the target instance in `VIVIAN_SERVER` and its `VIVIAN_TOKEN`. The CLI also accepts `VIVIAN_EMAIL` with `VIVIAN_PASSWORD` and closes the session it creates. `--demo user1`, `--demo user2` and `--demo admin` are local development fixtures. Use them for development requests only. Check the instance with `pnpm vivian status`.

## Choose the smallest query

| Request | Command |
| --- | --- |
| Which devices can receive a task? | `pnpm vivian devices`. Choose an online target owned by the signed-in account. |
| How many groups have I joined? | `pnpm vivian groups` and read `count`. The list contains joined groups and unread counts. |
| What is scheduled? | `pnpm vivian tasks`. Use the plan time zone. |
| Which methods can I reuse? | `pnpm vivian skills`. Check `enabled` before recommending a method. |
| Can I use web search or MCP? | `pnpm vivian tools`. Search order indicates configuration. Read `mcpStatus` for actual discovery. |
| Which model and limits apply? | `pnpm vivian models`. Only choose a model and effort returned by the account. |
| What happened in a run? | `pnpm vivian run RUN_ID`. Distinguish estimated context, actual token usage and unverified settlement. |

## Ask the assistant

For a task on a specific device, use `pnpm vivian ask "What time is it on this device?" --device DEVICE_ID`. A user can allow server continuation with `--handoff`. The receiving device must approve private data reads and the exact text sent for the run. On retries keep the original device, handoff choice, text and request ID together.

`pnpm vivian ask "What needs my attention today?"` and `pnpm vivian search "Node.js documentation"` send a message to the personal conversation. Use these when the user wants an assistant exchange or sourced web search. Form search queries from public terms. Return the source links and say when the tool reported a failure. Look for a completed `web_search` step before attributing an answer to live search.

For a retry, pass the same text and `--request-id` from the first attempt. A new message gets a new ID. Changes to a calendar, a group or an advisor handoff still go through the in-app confirmation flow. Change model preferences on request with `pnpm vivian model MODEL_ID --reasoning low`.
