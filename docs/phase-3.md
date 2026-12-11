<!-- Explains saved-session storage, checkpoint consistency, CLI commands and recovery limitations. -->
# Phase 3: persistence and recovery

The Docker backend now preserves both workspace files and Pi conversation history.
The local backend remains an ephemeral development option.

Phase 4 supersedes this filesystem adapter as the default: PostgreSQL/S3 now owns
new saved sessions. Use `--storage local` for the historical workflow below.

## Try it

```powershell
npm run dev -- --storage local
# Note the printed session UUID. Ask for a file change, then /exit.
npm run dev -- --storage local --list
npm run dev -- --storage local --session <UUID>
# /history shows prior messages. Send another instruction to restore the workspace.
```

`/sleep` saves and removes sandbox compute immediately. The next instruction
provisions a new container from the checkpoint. Automatic shutdown happens after
15 minutes without an active run; closing the app also saves and removes compute.
For a short development demonstration, use `--idle-timeout-ms 5000`.
`--sessions-dir <directory>` changes local storage. Listing requires neither
model credentials nor a running Docker engine. Reopening uses the current deployment
model configuration and API key while retaining the saved workspace and Pi history.

## Storage and consistency

```text
.zuse/sessions/<session-UUID>/
  state.json                    # metadata, last run, authoritative checkpoint pointer
  <checkpoint-UUID>.tar          # immutable workspace archive
  <checkpoint-UUID>.jsonl        # matching native Pi history, including compaction entries
  run-<run-UUID>.jsonl           # latest transcript for that run, even if interrupted
```

The initial import, every completed Pi turn, the end of a run, idle shutdown and
app shutdown create paired checkpoints. A turn includes the assistant message and
its finalized tool results. The checkpoint hook is awaited before the next turn;
it never races a file-mutating tool. Long commands remain bounded by tool deadlines;
there is no unsafe timer snapshot during an active tool.

Archives stream directly from Docker into trusted storage, with a 280 MiB transport
cap. The workspace still has its 256 MiB limit. Restore extracts only inside a new
container, never onto the host. Binary data, executable permissions, symlinks,
new files and deletions survive. Unlike initial import, checkpoints preserve the
whole workspace, including dependencies and Git metadata created inside it.

Workspace and history files are synced before their SHA-256 hashes and pointer
are committed through an atomic metadata rename. Incomplete writes cannot replace
the previous committed pair. Previous checkpoints are retained. Pi supplies the
native history parsing, graph reconstruction and compaction; Zuse adds persistence
coordination, not another memory or compaction implementation.

## Interruption and failure behavior

- A session lock prevents two local app processes from editing the same saved session.
  After an abrupt process kill, its heartbeat lock takes roughly 10 seconds to
  become reclaimable; retry opening if it is temporarily locked.
- Reopening verifies the checkpoint before removing the previous session's orphan
  container. It does not call the model or replay commands. A previously running
  run becomes failed, with a recovery notice.
- On the next user instruction, a new container and Pi session load the last committed
  pair. Later uncommitted edits may be lost. The interrupted transcript remains in
  its per-run file for inspection; it is not presented to the agent as proof those
  edits survived. A recovery message explains the checkpoint boundary.
- A failed checkpoint leaves the previous pointer unchanged and the run reports
  failure. Idle shutdown does not discard a workspace whose save failed. If saving
  still fails when closing, the app retains the container and prints its name for
  inspection instead of silently deleting unsaved data.
- Checksum mismatch or corrupt metadata stops restoration. No automatic rollback
  to a guessed older checkpoint is attempted.

This is local, single-host persistence. Storage belongs in durable object storage
for a deployed service. Checkpoints and transcripts contain repository data and
are gitignored; protect the storage directory. The model API key is not part of
saved configuration and is redacted from serialized history on a best-effort basis.
There is no automatic retention/deletion or total storage quota yet, so old
checkpoints accumulate. Database ownership, distributed worker fencing, object
storage, quotas, and public-release isolation remain later phases. Closing the
CLI ends execution; surviving a browser disconnect comes with the background API
and worker, not this terminal phase.
