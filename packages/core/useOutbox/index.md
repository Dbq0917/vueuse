---
category: Utilities
---

# useOutbox

Persistent, cross-tab outbox for reliable message delivery.

Messages are accepted even while the connection is down and survive a page
reload. Every tab sharing the same storage key works on a single FIFO queue,
each message is delivered at most once, the queue is bounded, and corrupted or
expired entries are dropped instead of being resent.

## Usage

```ts
import { useOutbox } from '@vueuse/core'

const { messages, send } = useOutbox<string>({
  storageKey: 'duty-desk-push',
  max: 50,
  ttl: 5 * 60_000,
  async sender(message) {
    await fetch('/api/push', { method: 'POST', body: message.data })
  },
})

// Always accepted, even offline. It is retried automatically and survives a
// page reload. Returns false when the queue is full.
send('hello')
```

## Deduping repeated actions

Pass a stable `key` so repeated clicks (for example several saves of the same
form) collapse into one message and are delivered once.

```ts
send(payload, { key: `save:${formId}` })
```

## Cross-tab coordination

All tabs using the same `storageKey` share the persisted queue through
`localStorage` and coordinate with a `BroadcastChannel`. Optimistic locking
(a storage revision) plus short ownership locks guarantee that a message is
claimed by one tab at a time, so simultaneous retries never fan out into a
storm.

## Reacting to dropped messages

```ts
useOutbox<string>({
  storageKey: 'duty-desk-push',
  sender,
  onOverflow(data) {
    // Queue was full, tell the caller the message was rejected.
  },
  onExpired(message) {
    // Message passed its TTL without being delivered.
  },
  onCorrupted(raw) {
    // Persisted payload could not be parsed and was discarded.
  },
})
```
