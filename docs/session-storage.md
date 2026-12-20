# Session storage and recovery

PostgreSQL stores users, sessions, runs, events, native Pi entries and checkpoint
references. S3 stores private Git bundles. Local Compose runs PostgreSQL and RustFS with persistent Docker
volumes. The runtime's local archive directories are disposable caches.
The last committed checkpoint pair is authoritative; commands are never replayed
automatically.

When the agent resumes a session, Zuse loads the saved files and matching
conversation together so the agent can continue from the last checkpoint.

Migrations run with `npm start`. For separately managed services, apply
`npm run db:migrate` before starting the API and worker. Migrations through 011 keep older
TAR, single-blob bundle and S3 history checkpoints readable.

Each checkpoint pairs a workspace version with a conversation head. Pi entries
are appended by their native IDs, with a separate rolling checksum for recovery. Restoring an older head and continuing creates a separate branch
that shares the earlier entries. Messages are saved as they finish. The worker
checkpoints before explicit writes, edits, dependency installs, previews and asset downloads,
and when a run completes, pauses for a question, fails, hits a limit or is cancelled.
Unchanged files reuse the existing Git snapshot. Shell commands and live previews
can modify files between checkpoints. A crash can lose those uncommitted changes.
Warm resumes verify conversation history and reuse the matching container.
Cold resumes reconstruct and verify the workspace archive.

Docker transfers files as temporary, sorted GNU TAR archives with normalized
modification times. The worker streams regular files into a bare Git tree and
stores the archive layout separately in that tree to preserve permissions, symlinks
and empty directories. It never checks out project paths on the host.

**Retention (migration 009).** The worker keeps the latest 20 checkpoints per
session by default. Set `ZUSE_RETAINED_CHECKPOINTS` before starting the worker
to change this, including for existing sessions. These are checkpoints, not
messages. Older restore points can expire. The original import, current version,
versions referenced by reviews or questions, and required Git ancestors stay
available. At ten bundles, Zuse shortens the chain to the earliest ancestor
that still supplies all reused file blobs. Chains can stay longer when needed.

The worker checks idle sessions for unreferenced uploads and abandoned quota
reservations. It waits at least an hour from ledger registration before removing
these objects. Deleting a session hides it immediately and attempts full object
cleanup without that delay. The worker retries incomplete deletions. Quota is
released only after storage confirms removal. Database records such as run
instructions and events remain soft-deleted.

Legacy filesystem sessions remain on disk. The app no longer reads them.
