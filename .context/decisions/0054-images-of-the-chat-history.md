# ADR 0054: The images of a chat history

**Status:** Accepted (2026-12-24). Since this decision was recorded, web and native clients have opted in on supported routes, and native apps can keep a protected, backup-excluded cache of up to 200 MiB that is cleared per machine on removal.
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

No client of today asks, and none gets a frame.
If one did get a frame that it does not know, this is what it would do, read in the code on 2026-12-24:

| Receiver | Unknown `chat_media_*` frame |
| --- | --- |
| Web, direct | nothing: `deserialize` gives null, and the socket stays open |
| Web, relay | ends the channel with "Unsupported relay application message." |
| Mac and iPhone, direct and relay | an `.unsupported` event, and the connection stays open |
| Older hub, from a session | drops it with one log line for each type |
| Older hub, from a client | ends the channel |

So the web client must know the family in `RelayMachineChannel` before it lists the client capability.

### 2. Announce

`chat_media_items` has at most 32 items and 32 KiB.
An item says which entry has the image, when, from whom (`person`, `tool` or `agent`), its type and byte length, and where known its size, its tool step and `afterEntryUuid`, the last visible entry before it.
It never has bytes, a path, a file name or a digest.

- **After a load** the newest 64 items follow `transcript_load_complete`, the newest frame first, each frame in the order of the history. `requestId` names the load. `final` marks the last frame of a batch, and `more` on it says that older images were left out.
- **`chat_media_list_request {before}`** gets the 64 before that one, in the same form.
- **Live** images follow the text of the entries that brought them, with `requestId: null`.
- Nothing is announced for an entry that the chat hides, or for a subagent's own step.
- **Every batch has an end:** a frame with `final`, or one `chat_media_refused` with the `requestId` of the batch. For a load, which has no operation of its own here, that refusal names `chat_media_list_request`. It comes when a frame could not be sent, or when the text of the load did not all reach the device. The client may load again.

What an item says comes from the history and was not checked.

### 3. Fetch

The client pulls, one chunk of 32 KiB at a time:
`chat_media_fetch_begin {binding, ref}` is answered by `chat_media_fetch_accepted` with the checked type, length, size and SHA-256.
Each `chat_media_fetch_read {transferId, seq, receivedBytes}` is answered by one `chat_media_fetch_chunk`.
`receivedBytes` is always `seq` times 32,768, and the codec refuses any other pair.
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
It is looked up only in the file that a history load of the same session would read at that moment, and only the very line that was indexed gives its image: the index keeps a digest of it, and any difference is `gone`.
The digest is a 64-bit xxHash3 with a seed of the process. It takes 3 ms for a history of 50 MB, which is 8 percent of the time to read one, where SHA-256 takes 30 ms.
That question is asked again after everything that waits: when the image is read, at the acceptance, at each chunk and for each live announcement.
So a session that becomes hidden, or whose history is replaced, ends its transfers with `gone`.
The file must be the regular file that the images were found in: a link, a pipe or a copy under the same name is `gone`.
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
A lock that another process holds for a moment, or a store that cannot be read, is `busy`, never `unavailable`, and it never hides the capability (#1999, [ADR 0055](0055-grant-authority-checks.md)).
On the relay a store that stays unreadable for two seconds ends the channel.
A direct connection closes at an unreadable store with its next message, whatever that is; this rule is older than the images and stays as it is.
A caller that has lost the session, or whose service has ended, hears `unavailable` on its own connection.
An announcement is as open as the text of the same history, which takes no lock.

### 6. Reading

Announcing decodes no image.
The length comes from the length of the base64 text, and the size from the first 64 KiB or from what the step itself says.
While a history is read for its text, `TranscriptMedia` keeps the place of each line that has an image, and none of its bytes.
`begin` reads that one line back, at most 16 MiB, takes only strict base64 with its padding, checks the first bytes against the named type, and applies the limits of image staging: 10 MiB, 8,192 pixels a side and 32 million pixels.
A PNG needs its whole IHDR chunk, and a JPEG needs segment lengths that can be and one frame header before its first scan.
The daemon decodes no pixel. The client does, so an interlaced PNG is served although staging refuses it, and an image with a good header and no pixels is an error of the client.
Reading, parsing and hashing an image of 10 MiB takes the main thread 21 to 23 ms of processor time (medians of 20, at most 32 ms, Bun 1.5.0 and 1.4.2, an Apple silicon Mac on 2026-12-24), so it has no thread of its own.

The bytes are held in memory, and only there: at most two transfers for a device, eight and 64 MiB for the process, 30 seconds without a read and five minutes in all.
One image is read at a time.
A begin that still waits is answered as soon as its session, its connection or the service ends, however long the file takes. It keeps its place until its read is over, so that at most eight wait.

### 7. An answer never waits for an image

On the relay the hub keeps one lane for the images of a channel (`media/relay-lane.ts`), on the pattern of the terminal lane.
A frame gets its counter only while nothing else is queued, arrives, runs or is on its way out.
The right to an image is decided then: a chunk with a counter still leaves when the conversation changes a moment later, because a numbered frame cannot be taken back without ending the channel.
A refusal is small and holds nothing of an image. It takes the ordinary queue at once, also while the message that caused a `busy` still waits.
At most 64 refusals wait while half of that queue is full, and more are dropped with a log line. A client with at most eight open requests never gets there.
A channel has one transfer at a time over all its sessions, and one chunk waits at most, because the device asks for each.
While a message to the same session waits for its child or its authority, a request for an image is `busy`: it neither overtakes that message nor waits behind it.
Only a message that names the session and the transfer changes it, from the socket that the transfer began on.
If the hub gives a transfer up, for example after 15 seconds without an answer to a read, it sends the session a cancel, and no other transfer begins until the session has it or 30 seconds are over.
If a screen and an image both wait they take turns (`remote/relay-lanes.ts`), so at most one of each is ahead of an answer on a slow connection.
The device does not ask for each announcement, so a ping goes behind each one, and the next one waits for its pong. At most 32 KiB of them are under way to a device.
At most 32 frames wait, and a list has a place for all of its frames before it goes to the session.
A load without a place is refused as a whole. Live announcements without one are dropped, and the next load has them.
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
- The web client keeps images in memory only, with separate pools and no waiting for memory: up to 64 MB of finished history image files in `ChatMediaStore` (evicting least recently seen ones that are neither on screen nor open in the dialog; if all held images are on screen or open, they stay and the screen bounds it), up to 64 MB of the person's own staged/sent previews in `SentImages` (neither pool evicts the other), plus running transfers bounded by concurrency (at most one on a relay channel, two direct, up to 10 MiB each). What the browser keeps while decoding or displaying an image is not counted.
- A Claude session keeps two small indexes, one of its live history and one of the last load.
- An image that the harness removed from its history is gone here too. Remi keeps no copy.
- The type and size of an item can be wrong. The accepted values are the ones to use.
- Tested with the Worker from source. Not tested with a deployed Worker, a phone or a signed app.

## Alternatives considered

- **Images, or small previews, inside `transcript_content`:** a load would run into the size and queue limits of the relay, and an answer would wait behind it.
- **Reusing `file_fetch_*`:** that family takes a path, keeps a private copy on the disk and is never previewed (ADR 0045).
- **A row for each tool result:** an older client would show empty rows.
- **Announcing over plain `ws://` and refusing the bytes:** a client would show places that it can never fill.
