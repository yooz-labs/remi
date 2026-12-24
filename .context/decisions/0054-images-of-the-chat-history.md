# ADR 0054: The images of a chat history

**Status:** Accepted (owner approval of the plan, 2026-12-24); the contract, the daemon and the hub are implemented for Claude; no client asks for images yet
**Date:** 2026-12-24
**Owner:** Yahya
**Builds on:** ADR 0011 (verify before you describe), 0032 (harness seam), 0034 (relay v2), 0035 (capabilities), 0041 (image staging), 0045 (file download), 0047 (terminal view), 0053 (composer)

## Context

An agent looks at images and makes some, and nobody sees them in the chat.
In the 120 newest Claude histories of the owner there are 548 images: 537 in tool results and 11 from the person.
All are base64 in the transcript, the largest is 507 KB, and one session has 330.
Tool results reach no client today, not even their text.

## Decision

### 1. A family of its own

`transcript_content` does not change, so an older client sees nothing new.
The images travel in eight messages, `chat_media_*`, decoded strictly by `packages/shared/src/chat-media.ts` as ADR 0045 decodes its own: raw frames of at most 64 KiB, no unknown or duplicate member, canonical encodings.
`packages/shared/tests/fixtures/chat-media/vectors.json` holds the cases that TypeScript and Swift both run.

The family is not in `ProtocolMessageMap`.
`deserialize` answers null for it, so a dispatcher that does not know it can never take a frame by accident.

A client asks with the client capability `chat_media` in its hello.
A session and a hub each list the capability `chat_media`: the session because it serves images on this connection, the hub because it carries the frames.
Over the relay a client needs both, because an older hub ends the channel at a message that it does not know.

### 2. Announce

`chat_media_items` has at most 32 items and 32 KiB.
An item says which entry has the image, when, from whom (`person`, `tool` or `agent`), its type and byte length, and where known its size, its tool step and `afterEntryUuid`, the last visible entry before it.
It never has bytes, a path, a file name or a digest.

- **After a load** the newest 64 items follow `transcript_load_complete`, the newest frame first, each frame in the order of the history. `requestId` names the load. `final` marks the last frame of a batch, and `more` on it says that older images were left out.
- **`chat_media_list_request {before}`** gets the 64 before that one, in the same form.
- **Live** images follow the text of the entries that brought them, with `requestId: null`.
- Nothing is announced for an entry that the chat hides, or for a subagent's own step.

What an item says comes from the history and was not checked.

### 3. Fetch

The client pulls, one chunk of 32 KiB at a time:
`chat_media_fetch_begin {binding, ref}` is answered by `chat_media_fetch_accepted` with the checked type, length, size and SHA-256.
Each `chat_media_fetch_read {transferId, seq, receivedBytes}` is answered by one `chat_media_fetch_chunk`.
`chat_media_fetch_cancel {beginId}` has no answer.
The last chunk ends the transfer: nothing was put on a disk, so there is nothing to settle.

`chat_media_refused` has one of seven codes.
`busy` is a normal answer: the same request may be sent again, and an open transfer stays open.
`gone`, `unsupported` and `too_large` are final for a `ref`.
`expired` says that this transfer is over.
`unavailable` says that this connection may not, now.
`malformed` is a bad frame, or a read out of order, which also ends its transfer.

### 4. A `ref` is no permission

It is 20 bytes: the id of the entry and the position of the image in it.
There is no room for a path, and no path is made from it.
It is looked up only in the file that a history load of the same session would read at that moment, and the line is parsed and compared again before its bytes are used.
A `ref` of another session, a made-up one, and one of a history that was replaced are all `gone`.

### 5. Who

The authority is that of the attached session's history, held to the rules of ADR 0053, section 3:

| Daemon auth | Connection | |
| --- | --- | --- |
| on | signed device, public TLS or loopback | yes |
| any | relay child, with the hub's descriptor of an enrolled device | yes |
| on | signed device, plain `ws://` from another computer | no |
| on | capability token without a device | no |
| off | loopback | yes |
| off | from another computer | no |

A proxy on the same host makes a remote person look local, as ADR 0053 says.

Device grant, attachment, runtime and binding, and on the relay the enrollment, are compared at `begin`, at the acceptance and at each chunk, in the same step as the send and under the device's grant lock.
A grant that was taken and given again is another grant.
A lock that another process holds for a moment is `busy`, never `unavailable`, and it never hides the capability (#1999).
An announcement is as open as the text of the same history, which takes no lock.

### 6. Reading

Announcing decodes no image.
The length comes from the length of the base64 text, and the size from the first 64 KiB or from what the step itself says.
While a history is read for its text, `TranscriptMedia` keeps the place of each line that has an image, and none of its bytes.
`begin` reads that one line back, at most 16 MiB, checks the first bytes against the named type, and applies the limits of image staging: 10 MiB, 8,192 pixels a side and 32 million pixels.
The daemon decodes no pixel. The client does, so an interlaced PNG is served although staging refuses it.

The bytes are held in memory, and only there: at most two transfers for a device, eight and 64 MiB for the process, 30 seconds without a read and five minutes in all.
One image is read at a time.

### 7. An answer never waits for an image

On the relay the hub keeps one lane for the images of a channel (`media/relay-lane.ts`), on the pattern of the terminal lane.
A frame gets its counter only while nothing else is queued, arrives, runs or is on its way out.
A channel has one transfer at a time over all its sessions, and one chunk waits at most, because the device asks for each.
If a screen and an image both wait they take turns (`remote/relay-lanes.ts`), so at most one of each is ahead of an answer on a slow connection.
At most 32 frames wait. Announcements over that are dropped, and the next load has them.
On a direct connection a chunk needs an empty socket, and otherwise the answer is `busy`.

### 8. Logs

A log line has an outcome and a byte count: never a `ref`, a digest, a name or text.

### 9. Other harnesses

`HarnessChat.media` is the seam: the items of the history that was read, and the bytes of one.
A harness that has it says so with `Harness.chatMedia`.
Claude has it (`transcript/transcript-media.ts`).
Codex and OpenCode follow without a change to the contract or to a client.

## Consequences

- A session process holds up to 64 MiB of images while clients fetch.
- A Claude session keeps two small indexes, one of its live history and one of the last load.
- An image that the harness removed from its history is gone here too. Remi keeps no copy.
- The type and size of an item can be wrong. The accepted values are the ones to use.
- Tested with the Worker from source. Not tested with a deployed Worker, a phone or a signed app.

## Alternatives considered

- **Images, or small previews, inside `transcript_content`:** a load would run into the size and queue limits of the relay, and an answer would wait behind it.
- **Reusing `file_fetch_*`:** that family takes a path, keeps a private copy on the disk and is never previewed (ADR 0045).
- **A row for each tool result:** an older client would show empty rows.
- **Announcing over plain `ws://` and refusing the bytes:** a client would show places that it can never fill.
