# Agent Note: History pages omit streaming chunk deltas

Status: implemented

English | [中文](2026-08-17-history-omits-streaming-chunk-deltas.zh.md)

## Problem

A session log stores every `assistant/chunk` delta a streaming turn produced — one event per token fragment, block start/end, and usage frame. The history RPC pages by message count (`maxMessages`, default 50), then ships every event in the page's seq range. On a heavy session, 50 messages expand to ~26k events and ~5.4 MB of JSON (measured on a real session): ~99% of the payload is chunk deltas that a viewer never renders. Over a phone's Tailscale path this is a 10+ second history load; the desktop feels it too as the session grows.

The chunk run is streaming-only: `assistant/message` events carry the complete `message.content`, and the conversation reducer renders history from those events directly (`toAssistantBlocks`), using chunks only to animate live turns. Replaying the chunk run to a history viewer is pure payload.

## Decision

`historyPage` (the single function behind `session.history` and the detached/subagent history reads) filters `assistant/chunk` out of the events before paginating. Message-based pagination is unchanged — the page still holds the same message window, just without the redundant deltas. The client's `loadOlder` continuity assertion is relaxed from exact adjacency (`tail.seq + 1 === baseSeq`) to "actually older" (`tail.seq < baseSeq`), so stripped chunks between pages do not trip the fail-soft guard. The live mux event stream is untouched: streaming animation still receives every chunk.

The one content loss is an interrupted turn whose partial text exists only as chunks and never got an `assistant/message` — history shows the interruption, not the half-written text. This is a rare, transient state and the trade is accepted for the payload win.

## Alternatives considered

- **Keep the full event page and compress the WebSocket**: the transport has no permessage-deflate; adding it is a transport change with far more surface and no effect on the stored-log growth.
- **Filter on the client after receipt**: the bytes still cross the wire; the phone load stays slow.
- **A config flag for chunk elision**: the deltas have no history-viewing value for any client; a knob would codify a choice nobody needs to make.

## Consequences

- History pages shrink ~50x on chunk-heavy sessions (5.4 MB → ~200 KB for the measured page); phone history loads drop from 10+ seconds to well under a second.
- Page boundaries are message-based and unchanged; `hasMore` semantics are unchanged.
- `assistant/chunk` events remain in the stored log and in live mux frames; nothing about streaming or persistence changes.
- The `loadOlder` guard still drops a page that is not actually older (defense against an out-of-order server), it just no longer mistakes stripped chunks for one.
