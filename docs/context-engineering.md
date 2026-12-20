# Context engineering

Zuse decides what the main agent should see on each model request. Pi still runs
the conversation, calls tools and summarizes long sessions. Zuse adds a short
view of the current job, relevant repository guidance and selected evidence.
This version makes no changes to prompt caching.

## What changed

| Area | Before | Now |
| --- | --- | --- |
| Instructions | One permanent block included detailed procedures for installs, previews and publishing. | Core requirements stay visible. Zuse adds the relevant procedures as work unfolds. |
| Repository knowledge | Zuse learned the project through user messages and explicit searches. Automatic project loading was disabled. | Saved Docker sessions scan a few known files and names. File access brings in more specific guidance. |
| Progress | Pi history and the model's summary carried the task between turns. | A separate task record preserves constraints, decisions, pending work and recent tool evidence. |
| Long-term knowledge | A new session started without facts learned in other sessions. | A worker can retrieve selected project notes from the same owner's other sessions. |
| Large results | Individual tools applied their own limits. Returned text could occupy many subsequent requests. | Large results get a preview and a reference. Older results can shrink further under pressure. |
| Recovery | A checkpoint paired Pi history with the workspace. | The same pair includes task records, saved output and a pointer to the project's notes from that session. |
| Measurement | Provider usage, quotas and evaluation reports showed overall consumption. | Each main-agent request also records the size of its different parts and any reductions. |

For example, ask Zuse to fix a checkout button. Before the first model call it
can see the root guide and the names of the available test scripts. Reading
`web/src/Checkout.tsx` can bring in `web/ZUSE.md` and a matching frontend rule
for the next call. A long test log gets a preview. If the conversation is later
summarized, the task record can still say which file changed, which command
failed and what remains to verify.

## 1. What the model sees

[Agent setup](../src/agent.ts) keeps the tool allowlist, sandbox boundaries,
credential restrictions, publication approval and UI verification requirements
in the main instructions. [Procedures](../src/context/prompts.ts) add short,
trusted instructions for dependencies, browser work, debugging or publishing.
Selection uses words in the current request, available tools, file extensions,
tool activity and failures. For example, reading a TSX file activates browser
guidance when browser tools are available. These hints can miss unusual wording.
They never grant permissions.

The [context manager](../src/context/manager.ts) takes Pi's current messages and
inserts one temporary reference message before the latest user message.
It contains the task, a memory index and the project overview. Zuse rebuilds
it on each call, so old copies do not pile up in conversation history. Its text
limit is one fifth of the configured input budget in characters, with a minimum
of 512 and maximum of 7,200. Task information goes first. A truncation marker
means the agent may need to read the original files.

Repository text, tool output and remembered facts are untrusted references.
They cannot enable tools or authorize a push. Pi's automatic extension,
package, command and skill discovery remains off. Read-only investigators keep
their own separate conversations and four inspection tools. The parent must
include the relevant context in each investigation request.

## 2. Project discovery and ZUSE.md

At the start of each saved-session instruction the [scanner](../src/context/project.ts)
runs inside the active Docker workspace. It samples up to 80 non-hidden root
names, skips `node_modules`, looks for common language manifests and lockfiles,
and extracts selected script names from a bounded read of `package.json`.
It suggests commands such as `pnpm run test` without executing them. It does
not walk the source tree or build an embedding index. The agent can use
`ls`, `find`, `grep` and `read` to investigate further.

Put short project guidance in a file named **ZUSE.md**. Send `/init` by itself
to ask the agent for a proposal in chat. This expands into a request to inspect
the project and show a draft without writing files. Review the draft before
asking Zuse to save it. For example, a root guide might contain the following.

```md
# Checkout service

- Run npm run test:checkout for payment changes.
- Keep API response fields compatible with the mobile client.
- The generated client comes from schema/api.json.
```

- **Root guide.** The overview includes up to 1,400 characters of the root
  `ZUSE.md`. Put the most important project-specific facts first.
- **Nested guides.** Direct `read`, `write` and `edit` calls trigger a check of up
  to six parent directories for their own `ZUSE.md`. The guidance appears on
  the following model call. Read before editing to see it in time. Shell-only
  file access does not trigger this lookup.
- **Path rules.** Put individual Markdown files directly under `.zuse/rules/`.
  Zuse checks up to 16 rule headers and loads the bodies of matching rules
  on file access. Use a single unquoted `paths` line with comma-separated
  workspace-relative patterns. The supported form is deliberately narrow.
  Use letters, digits, underscores, slashes, dots, hyphens, `*` and `**`.

```md
---
paths: web/**/*.tsx, web/**/*.css
---
Check keyboard focus and verify the narrow layout in the browser.
```

Zuse retains up to four recently relevant guides or rules at 700 characters
each in the snapshot. Lookups are reused during an instruction and refreshed
on the next one. A missing file, invalid header or failed scan leaves normal
inspection tools available. The scan skips symlinks and never executes
project code. Local workspace imports allow only direct Markdown rules from
the otherwise excluded `.zuse` directory.

This repository's [Git ignore file](../.gitignore) covers root and nested
`ZUSE.md` files and `.zuse/`. An ignored file can still be read inside a
workspace, included in private checkpoints and sent to the model. Keep secrets
out of guides. GitHub sessions only have files present in their imported
snapshot or created in that session. An ignored local guide will not arrive
through a Git clone. Other repositories need their own ignore rules.
Git continues to track files that were already committed.

## 3. Task memory and checkpoint recovery

[Task memory](../src/context/memory.ts) starts with the first instruction and
keeps a short copy of the latest follow-up. The model uses `updateTask` to
replace individual fields for the goal, constraints, decisions, completed work,
pending work and blockers. For unrelated work it can set `newTask` with a new
goal. That resets the task record while preserving conversation history.
The quality of these fields depends on the model recording them.

Zuse also tracks up to six recent successful file targets from explicit
writes, edits and asset downloads, plus the last four shell observations.
An exit code belongs to the command that returned it. A running shell is
still pending. Shell edits may change other files, so check the actual
workspace and test output before claiming success.

Progress is stored as non-chat Pi entries on the active history branch.
[Saved sessions](../src/sessions/session.ts) commit that branch with the matching
workspace. When the agent resumes, Zuse loads the task record that matches
the saved files. A crash can still lose work since the last checkpoint.
The worker never automatically replays an interrupted command.

## 4. Project memory across sessions

The agent can use `updateTask` with `remember` to record a reusable fact under
`architecture`, `conventions` or `debugging`. Each topic holds one note of up
to 900 characters. The index includes the topic and a 90-character preview.
The agent can use `recall` for the full note. Saving a topic replaces its
previous value in this session. These entries serve the purpose of a memory
index and topic files without creating a public `MEMORY.md` in the repository.

[Migration 015](../migrations/015_project_memory.sql) adds a checkpoint pointer
to notes already stored in quota-accounted Pi history. Run `npm run db:migrate`
before starting separately managed services. `npm start` runs migrations
automatically. Old checkpoints have no shared notes until a note is recorded.

After checking repository access, the worker looks up the current checkpoints
of up to 16 other ready sessions with notes, newest checkpoint first. They must
belong to the same owner and match the GitHub repository ID or the configured
local workspace reference. The newest matching checkpoint wins for each topic.
The active session's own notes take precedence. Restoring or deleting a source
session changes what future lookups can see. This lookup shares only notes.
Full chats, task records and command output remain session-specific.

Treat notes as potentially stale, especially across branches. Verify facts
against current files. Never store credentials or sensitive user information
in notes. Common credential patterns are rejected, but detection is incomplete.

## 5. Large outputs, compaction and limits

[Output handling](../src/context/output.ts) bounds large text results from file
inspection, commands, web searches and fetches, browser snapshots and interactions,
dependency installation and delegation. The threshold is one eighth of the
input budget in characters, clamped to 512–6,000. A preview shows the start,
the end and up to three error-like lines from the middle. Identical large
successful results can reuse an earlier reference.

The agent can call `readOutput` with the saved ID and a zero-based character
offset to page through the text on the active branch. This recovers the text
the tool returned. An earlier limit inside the underlying tool may already
have removed some output. Saved text consumes history storage.

Before sending a request Zuse can shorten older tool messages while preserving
their call IDs and recent results. Older browser screenshots drop out after
the model has had a turn to inspect them. The original history remains
available under the existing checkpoint and screenshot retention rules.

Pi continues to summarize long conversations. Zuse reserves at least the
configured output allowance, normally half the context window up to 16,384
tokens. Pi targets roughly one fifth of the input budget as recent history,
up to 20,000 tokens. The next normal request includes the task record again,
even if the summary missed a constraint. User details that never reached
task memory can still be lost during summarization.

Size estimates are approximate. The gateway independently enforces its payload,
image, output and quota limits. A very large instruction, batch of results or
summary can still exceed those limits.

## 6. Diagnostics and verification

Each main-agent projection appends a `zuse.context.v1` record to Pi history.
It reports the input allowance, serialized bytes before and after shortening,
bytes by message role, snapshot size, procedure count, shortened result count,
scan failures and original versus preview bytes for clipped tools. The record
contains counts and sizes only. These are internal measurements before provider
formatting. Use provider usage for actual token totals.

Run `npm test` to check the context layer, including forced Pi compaction with
a scripted model. The Docker persistence suite covers guides and restart recovery.
The tools integration suite checks that project notes respect ownership, project
boundaries and checkpoint selection. Harbor evaluations use the shared agent
and log these records in `native.jsonl`. Their separate task environment has
no saved-session Docker scan or cross-session database lookup. Compare task
success, token usage, model calls and elapsed time on the same tasks and model
before drawing performance conclusions.
