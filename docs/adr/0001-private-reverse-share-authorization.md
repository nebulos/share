---
status: accepted
---

# Private reverse-share upload ownership

## Context

A reverse share accepts uploads for its creator. An anonymous upload has no
`creatorId`, so the previous owner guard treated it as publicly editable even
when the reverse share disabled public access. Requiring a login throughout
would prevent anonymous uploads; preserving unrestricted owner operations after
completion would defeat the recipient's privacy setting.

## Decision

Approved by the service owner on 2026-12-23.

For anonymous private reverse shares, the matching reverse-share token permits
owner operations while `uploadLocked` is false. Once completed, owner operations
require the reverse-share creator or an administrator. Existing authenticated
uploader ownership remains unchanged. This guard grants eligibility only:
service restrictions still apply, including the prohibition on deleting an
anonymous share unless the caller is an administrator.

Private file access and share-token issuance use the existing uploader/recipient
identity policy. Completion decrements the reverse share linked in the database,
not a reverse share selected by a request cookie. Local and S3 file operations
require both the file ID and the authorized share ID to match. S3 uploads also
reject further file-data writes to completed shares. An existing multipart
upload may still require an S3 abort command.

## Consequences

(+) Anonymous uploads remain possible without granting continuing owner access
through the upload token after completion.

(+) File access and token issuance enforce the same private-share boundary.

(-) The reverse-share token is shared upload authority, not a per-upload owner
identity. Its holders can manage unfinished anonymous uploads under that reverse
share. An authorized recipient or administrator reopening an upload restores
this capability while it remains unlocked. Completing a reopened share
decrements the linked reverse share's remaining uses again.

(-) Completion still has non-transactional email, scanning, counter and state
updates. This change corrects the database association; it does not guarantee
atomic completion or recovery from every failure. Upload lock and size checks
are not atomic with S3 writes: concurrent chunks, other unfinished files and
completion can race with the check. Size accounting covers persisted files and
the current in-memory multipart session, matching the sequential Local upload
budget. A first-chunk retry aborts its old session before starting a replacement
or counting the replacement's bytes. `NoSuchUpload` is treated as completed
cleanup. Other abort errors are logged and block replacement of the current
session on a retry using the same file ID; denied abort permissions can block
that retry. A retry using a new file ID is not blocked. If the first chunk fails
before returning its server-generated file ID, the client may be unable to
retry cleanup of that session, leaving orphaned S3 parts. If both the first chunk
and its abort fail, the client may also be unable to reach the retained in-memory
session entry. Without a later request for that file ID, the entry persists until
process restart. Original upload errors are logged before cleanup is attempted. Cleanup and completion remove the
in-memory entry only when it still refers to that request's session; a late
failure cannot abort a replacement session.

(-) Session state is not durable across process restarts. Abandoned uploads with
no later request and uploads interrupted by a restart can leave S3 parts behind;
this patch adds no background reaper or bucket lifecycle policy. Lock or size
rejection sends no S3 command when no session exists, but aborts a pending
session belonging to the same share.

(-) No raw file IDs or S3 upload IDs are added to logs. Existing error logging
identifies failure classes, but reliable correlation of a session across requests
has not been verified. Operational tracing remains an open check; any additional
correlation should avoid exposing bearer-like resource identifiers.

(-) Ordinary public anonymous shares retain their existing ID-based owner
operations. A valid reverse-share token permits anonymous uploads even when
`share.allowUnauthenticatedShares=false`. Creating a public reverse share can
therefore expose this owner policy; it requires a separate decision about
per-upload owner capabilities. Read-only production checks reported by the
coordinating agent on 2026-12-23 found no reverse shares and no anonymous shares,
which limits current exposure to this path. The same checks found
`share.allowUnauthenticatedShares=false` and one S3 share; that setting alone
does not exclude anonymous reverse uploads. These observations do not prove
absence of past disclosure or loss.
