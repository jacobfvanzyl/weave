---
status: accepted
date: 2026-12-13
---

# The Dispatcher keeps the inbox and sends pushes directly

ADR 0027 put both incoming webhooks and outgoing pushes at the Edge because senders on the
internet cannot reach the tailnet. Only webhooks need that public address. The Dispatcher
can [connect to Apple itself](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns).
For one person's app (ADR 0035), this keeps the device tokens and signing key on their own
computer and lets push work without deploying an Edge. The person accepted this change on
2026-12-13 (WVE-177, WVE-117).

## One inbox across devices

Apple can delay, replace or drop an alert. The Dispatcher keeps an inbox independently of
delivery. A request that needs a person gets one item across devices. Seeing that particular
request in a visible, focused window can suppress a push after a short grace period (initially
30 seconds). An attachment, receiving an alert and reading a Bot's messages say nothing about
whether the person saw the question. The Host alone knows whether it still needs answering.

A service follows the outstanding permissions and elicitations by opaque request ID. This
leaves client tool calls out and catches another question while a thread stays waiting. A
connection lost leaves the last known items uncertain until a fresh snapshot. A push contains
generic text and an opaque item reference. Tapping fetches current state over the usual pairing.
An answer needs a fresh action on the same live request, even if the Bot now has a new thread.

The existing Ask policy waits even with nobody attached. Reject follows ADR 0026 and WVE-147.
WVE-281 adds a separate opt-in bounded wait through detachment for selected work. Expiry
denies or dismisses. Watching as a service never counts as attending. An agent may request
attention through a service tool under policy, without choosing a device or lock-screen text.

## Ingress

Tailnet senders can reach a private endpoint directly (WVE-146). Public asynchronous senders
post to the optional Edge (WVE-117), which stores the original bytes and verification headers
durably before acknowledging receipt. The Edge sees the incoming HTTP request and seals queued
bodies for the Dispatcher. It holds no webhook signing secrets, thread content or Apple key.
The Dispatcher dials out, acknowledges a receipt only after storing it, verifies signatures
before admitting events, and records a matching occurrence with its delivery under a stable key.
An HTTP acknowledgement alone grants no authority to start work.

A provider that requires an immediate challenge response needs its own adapter. Outbound
streams and polling can bypass the Edge. Rules choose work and permissions from saved
configuration. Even a signed event can carry untrusted text. A connection's permission to
receive events is separate from its permission to read or change an external service (WVE-283).

These decisions describe the intended behaviour. The Host and Dispatcher specs track what
each version implements.
