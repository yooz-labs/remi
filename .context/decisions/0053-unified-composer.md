# ADR 0053: One composer contract for every harness

**Status:** Accepted (owner answers Q2, Q3, Q5 and Q6, 2026-12-22 and 2026-12-23). P0-4 supersedes Q5 and Q6 for interactive text sends. Implemented in the daemon, the web client and the Mac and iPhone apps. Signed builds, physical devices and a deployed Worker are not tested.
**Date:** 2026-12-23
**Owner:** Yahya
**Builds on:** ADR 0011 (verify before you describe), 0031 (held prompts), 0032 (harness seam), 0034 (relay v2), 0035 (capabilities), 0041 (image staging), 0042 (image insertion), 0043 (structured chat)
**Evidence:** [the characterization](../../docs/unified-composer-characterization.md) of Claude Code 2.1.357, agy 1.6.3 and Codex 0.179.0

## Context

Each harness had its own way in.
Claude took typed chat with no receipt, Codex took `chat_submit_request`, agy took nothing, and images went to Claude only.
Each new harness would have needed changes in every client.

## Decision

### 1. One request, one result

`composer_submit_request` names the session, a sequence, the harness's own conversation (`binding`), the text and up to four staged images.
`composer_submit_result` echoes the request id and the sequence with one outcome.
Both are decoded strictly from the original text, by `packages/shared/src/composer.ts` and by `ComposerProtocol.swift`, which run the same `vectors.json`.

- **accepted**: `started`, `steered`, `queued` or `pty_submitted`, with an optional opaque turn id.
- **refused**: nothing was written.
- **uncertain**: something may have been written. No client may send it again by itself.

`harness` is an open set and its conversation id is opaque, so a new harness needs no codec change.
A null conversation id is valid only while the session has none.
The codes are closed for this capability: a new code needs a new capability.

**`queued` is provisional.**
On the connection that sent it, exactly one later result with the same request id and sequence settles it.
After the connection has closed there is no result on any connection.

**Interactive Claude Code and Antigravity sessions queue text by default (P0-4).**
Text submitted during a running turn waits in `TurnQueue` and is sent once the driver positively observes idle and the terminal is ready.
Delegated Claude workers keep their inbox ordering and the composer refuses their sends as `busy` during a running turn. Codex still uses `turn/steer` during a running turn.
An explicit next-message model selection requires idle and an empty queue. Sends with staged images remain unqueued and are refused as `busy` while the queue is non-empty.

### 2. What a client is told

- The capability `unified_composer` says "this daemon speaks the contract". Every process of this build lists it on every `hello_ack`, also where nothing takes a message. `PROTOCOL_VERSION` stays 1.
- `composer: {input, attachments}` on a session row is a fact about the session. On a `hello_ack` it is also about that connection: both are false for a sender that section 3 refuses.
- `attachments` is true for Claude and Codex while authentication is on and the host could open its image storage. It is false for agy.
- Short states, such as a running turn or an open prompt, are results of a send. They never change either one.

**On the relay, both ends must list the capability.**
An older hub closes the whole channel at a message type that it does not know, and a hub that was not restarted after an upgrade is such a hub.
A client waits for the session's own acknowledgment on Direct and for both the hub and session acknowledgments on Relay, even when the hub is older.
Once all required acknowledgments arrive, the client uses the unified path if all list the capability and the older path otherwise.
The decision stays fixed for that socket and session.
`composerPath` is that rule, in both languages.
A hub never adds, removes or changes the capability or the field of a session behind it.

### 3. Who may send

| Daemon auth | TCP peer | Proof on this connection | Authority |
| --- | --- | --- | --- |
| on | any | signed device | signed Direct |
| any | loopback | capability token and relay descriptor | relay child |
| on | loopback | capability token only | refused, `unavailable` |
| on | any | none | still challenged: no `hello_ack`, and the frame is not decoded |
| off | loopback | none needed | local |
| off | not loopback, or unknown | none | refused, `unavailable` |

"Off" is the daemon's own setting. A connection without an authenticator is no sign of it, because a local peer with the capability token has none either.
No header is read. **A proxy on the same host makes a remote person look local**, so `--no-auth` behind such a proxy gives every one of its users the message box.

This reverses ADR 0043's rule that structured submission needs authentication.
On a daemon without authentication every local peer can already type into the session, so refusing the safer path protected nothing.

A relay descriptor keeps its own checks also on a daemon without authentication, because the person behind it is remote.

### 4. How long that holds

One authority is captured at admission: the device key and its grant epoch, the enrollment epoch and child socket on the relay, the connection and attachment, the session, its runtime, the binding, and the driver's context.
It is compared again in the synchronous step of each write, at the paste and at the Enter.
For a sender with a device key, signed Direct and relay, that step runs under the device's grant lock.
A local sender on a daemon without authentication has no grant and no lock: its connection, attachment, session, binding and driver context are compared in the same step.

- Lost before the paste: `refused`, zero bytes.
- Lost between the paste and the Enter: `partial_input`, and no Enter. A grant that is given again in that gap has a new epoch, so it changes nothing.
- Results are delivered in the same way. A sender whose authority is gone gets a reduced result, never a turn id.

| On a closed connection | Signed Direct | Relay child | Local |
| --- | --- | --- | --- |
| A queued message | sent once, if it is text only and the device was attached to the end (Q2) | dropped, zero bytes | dropped, zero bytes |
| Its result | nobody gets one | nobody; the machine channel ends | nobody gets one |

A connection that closes before it could hear `queued` is treated the same way.
The cancellations happen at the close and do not wait for the turn to end.
The relay child owned the sequence and the receipts, so nothing could report an outcome.
A detach, a revocation, a new grant, a new conversation, a restart or 30 minutes ends a surviving message with zero bytes.
A reconnect starts a new sequence. A request id that is queued or among the last 64 finished ones is refused as `conflict`, and nothing is ever replayed.

One connection has at most 32 requests that are not answered yet; the next one is answered at once and nothing of it is kept.
A new sequence is refused as `unavailable`.
A sequence that already arrived is never refused for the limit, because its first request may still write:
it gets the receipt that exists, reduced if the grant lock is busy, and `delivery_unknown` while there is none.
Requests that arrive together share a bound of one second where grant acquisition can wait, and a closed connection waits for it no longer ([ADR 0055](0055-grant-authority-checks.md)).

### 5. One owner of a staged image

`ImageStagingService` holds the only state of an artifact: available, reserved by one request, or used up.
`image_insert_request` and the composer both reserve through it, all images of a request or none.
Right before the write every image is checked again: owner, binding, expiry, the held file and its present path.
Then all are used up, and then the write runs. That is final, also when the write fails.
A refusal before the write gives them back. Waiting never extends an expiry.

An image belongs to the connection that uploaded it. Another connection of the same device gets `attachment_unavailable`.

### 6. Images over the relay (Q3)

The frames, bounds, decoder and storage are ADR 0041's.
The hub checks each decrypted frame with the strict decoder and passes its original text to the child, as it does for file downloads.
It keeps no image byte.
The child owns the state from the first frame on, so its loss ends the machine channel.
The Worker does not change and carries only channel frames.
One chunk is in flight per transfer. The largest image needs 320 round trips inside ADR 0041's five minutes, which is 0.9 seconds each (computed); a slower link gets `expired`.

A native caller also needs the owner's `[daemon.panes].native_images`.
The device's machine `hello` says whether it is one, so the hub refuses every image before it.
The hub opens a child socket with one `hello`, perhaps before the device's own. A child that was told otherwise than the device says takes no image on that channel, and the hub refuses the frame. Any later `hello` can make the caller native, and none can take that back.
`image_staging` and `image_insertion` keep their v0.9.x meaning, signed Direct and Claude only, and are never listed on the relay.

### 7. What the older frames keep

`user_input` and `chat_submit_request` keep their codes, timing and capability rules, and are never queued.
One refusal is new: while text that Remi left without an Enter may be in the terminal's message box, `user_input` is refused as `INPUT_NOT_DELIVERED`, because its Enter would send both.
It still goes out together with a person's own draft or an inserted image, as before.
A typed card answer, `/compact` and a parent agent's message ask for the whole state of the box: they are refused while it may hold any unsent text, also a person's. The parent agent gets `prompt_up`. An owner's hand-back does not empty the box, so it does not change that.
`acceptsTypedChat` and `chatMode` keep their values, so an older client still sees agy as read-only.

Shell mode can survive clearing the text in Claude Code and Antigravity.
Remi prefixes a message or an image reference with one Backspace in the same write when the box is known to be empty, the program is idle, and no Enter is awaiting a report.
During work or an unknown turn state, it uses Backspace only when shell mode is possible.
An older client's text is refused if a draft may be in shell mode.
A failed image write does not establish that shell mode ended.
Antigravity's Ctrl-C is never counted as clearing the draft.

### Amendment for #2008. Clear a draft at the computer

`composer_clear_request` names the session, request id, connection sequence and exact conversation binding.
`composer_clear_result` echoes the request id and sequence with `cleared`, `refused` or `uncertain`.
Clear has its own sequence per connection and session, uses the same authority as Send, and shares the human write lane for delegated sessions.
The web client offers it after `tui_busy` when the session ack lists `composer_clear`.
Over Relay the hub ack must list it too.

The daemon writes one Ctrl-C at the serialized input boundary only when Claude reports that its main turn is at rest, the prompt signal is clear, and it has reason to believe one press will clear a draft.
Clear accepts the last main-agent `idle` or `done` report when it is newer than the last message, Enter, and main-agent tool hook.
At least one second must pass since the later of that report and the last main-agent Stop or StopFailure.
A continuing turn is assumed to emit `working` or a main-agent tool hook.
It refuses when a Ctrl-C has reached the terminal in the previous five seconds.
An observed prompt, agent report or terminal key within 300 ms leaves the draft uncertain.
One press also clears a `/` or `@` list with its text (Claude Code 2.1.358). It leaves shell mode on, so a cleared box keeps that mark and the next message resets it as above.
Before Claude has turned on bracketed paste its box is not live, and Ctrl-C could end the program, so clear is refused.
A clear can discard the terminal draft and let Stop type `/exit` again.
The web draft stays available for the next deliberate Send.
Antigravity 1.6.4 uses one write of three CSI-u Escapes.
It requires rest observed after the last Enter that could start a turn and the last work hook, a visible cursor, and the normal screen.
A tracked empty-box Enter and the exact local `/clear` command can reuse the previous idle report after a one-second quiet period following Enter.
A past overlay shortcut can still block Send.
At the normal idle prompt, Clear can pass the context-change marks for the verified Alt+B/F/D, double Escape, Ctrl+O, and Ctrl+R shortcuts.
The verified Alt+Backspace edit does not set a context-change mark.
Ctrl+G opens an external editor, and its mark and those of other unprobed context-change keys continue to block Clear as busy even after a verified shortcut.
A witnessed clear resets the verified marks and can retire pending Enters, keeping a bounded record to recognize late reports.
Both harnesses refuse clear when an Enter may have arrived without a reliable record.
Claude Code also refuses when an overlay key was pressed or an Enter awaits a report.
Managed PTY clear refusals log the guard that fired without recording draft text.
Codex sends directly to its thread and does not offer Clear.

## Consequences

- **What a pasted message cannot guarantee (Claude and agy).** The check and the Enter are one step in Remi, but not in the terminal program. A dialog that opens after the last byte that Remi read can take the Enter. `pty_submitted` says only that the text and its Enter were written.
- **Text without its Enter, and Stop.** Stop types `/exit` only after the terminal accounts for the draft and every earlier write.
  An edited submission can provide that proof if a later turn report exactly matches a fully tracked Enter after the draft.
  Otherwise Stop closes the session without typing.
- **Proof from a terminal Enter.** A turn report with the complete text of a pending Enter can confirm that Enter and the input before it.
  If several Enters have the same text, the oldest one is used.
  Text that was left in the box would be part of the report, so an exact match proves that the box held nothing else.
  Known limit: two messages of the same text, where something swallowed the second Enter while the report of the first was late.
  Newer typing, writes, and editor keys keep their own state.
  Without an exact match, the existing rules still apply.
- **When a send stays refused.** Clear the terminal’s normal message box and type and send one short, fresh message there.
  Remi can recover when the report identifies the complete text of that Enter.
  The first one can follow a text that Remi does not know. Then the second one frees the box.
  Claude Code can also clear an ordinary draft with Ctrl-C once bracketed paste is on.
  In the Antigravity capture, Ctrl-C left the draft and displayed `press ctrl+c again to exit`.
- **A confirmed remote clear** also frees the box for every sender, with Stop.
- **What Ctrl-C proves.** Claude Code clears the input on the first press when idle and can exit on a second press. [Claude Code documentation](https://code.claude.com/docs/en/interactive-mode)
  Remi counts one press only when Claude is known to be idle and no Enter waits for a report.
  Remi counts another press for a running turn, each unreported Enter, and a possibly open history search or transcript.
  Before pressing again, wait until Claude no longer warns that the next press exits.
  An Enter that is never reported, such as for `/model`, costs an extra press.
- **What Ctrl-U proves.** The same page says "Delete from cursor to line start". So it empties the box only for a draft that was plainly typed, on one line shorter than the terminal by a margin, with no cursor key since. It never clears text that Remi left.
- **Keys while a prompt counts as up.** One function says so for a program (`promptUpFor`), and the message box, the reading of a person's keys, chat, `/compact`, a parent agent's message and Stop all use it. It includes the program's own report that it is blocked, and for agy a hidden cursor. A key of that time never empties the box: Ctrl-C, Ctrl-U or a cursor key makes its text unknown. The signal can outlast its prompt, because a No in the terminal is reported by nothing until the next message. An Enter of that time counts when the program then reports exactly what the person typed. Where that cannot be compared (a paste, a recalled message, an edit with the cursor keys, a command that is never reported) the draft stays and the apps get `tui_busy`. A number key is no draft if it was the first and the last key at Claude's prompt and the call of exactly that prompt then ran or failed. When only the turn ended, it stays one.
- **How this was checked.** `message-box-model.test.ts` runs fixed and randomized sequences against independent Claude Code and Antigravity models.
  No box that is really empty may stay refused after two short messages at the terminal, for either program.
- **The known gap.** A prompt that no signal announces, because its hook is late or its signal ended by its age, can take keys and text of Remi. The model counts these apart.
  Claude Code Vim mode can change what Escape, Backspace, and Ctrl-U do, and this guard assumes the normal editor.
- **A report has no sender.** Another window that resumed the same conversation reports to the same session.
  Its report can be mistaken for the oldest possible Enter in this terminal.
- **`shell_text`.** Text whose first visible character is `!` runs as a shell command in Claude or agy without a permission check.
  The composer refuses it for both harnesses.
  Codex takes it as text.
  Typed chat from older clients still allows a leading `!` as the person's explicit choice.
- **agy.** The driver writes only while agy waits for a message. The composer queues interactive text during a turn and releases it when the driver observes idle and is ready. Some starts leave agy `starting` until its next `idle` report (see [the driver notes](../../docs/agent-reference/harnesses-and-codex.md)).
- **What was measured.** Only PNG was sent to the real command-line programs, one per program. JPEG was tested up to the program's input.
- Relay images were tested with the Worker from source. They were not tested with a deployed Worker, from a phone, or from a signed app.
