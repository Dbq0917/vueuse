import type { Awaitable } from '@vueuse/shared'
import type { ShallowRef } from 'vue'
import type { ConfigurableWindow } from '../_configurable'
import { tryOnScopeDispose } from '@vueuse/shared'
import { shallowRef } from 'vue'
import { defaultWindow } from '../_configurable'

export interface UseOutboxMessage<T = unknown> {
  /**
   * Unique id of the message. Shared across every tab, so the same
   * message is only ever delivered once.
   */
  id: string
  /**
   * Payload handed to the sender.
   */
  data: T
  /**
   * Creation timestamp (epoch ms).
   */
  createdAt: number
  /**
   * Expiration timestamp (epoch ms). `0` means the message never expires.
   */
  expiresAt: number
  /**
   * Number of failed delivery attempts.
   */
  attempts: number
  /**
   * Epoch ms until which delivery is paused (backoff or an ownership lock).
   */
  lockedUntil: number
  /**
   * Id of the tab currently owning the delivery, empty when idle.
   */
  ownerId: string
}

export interface UseOutboxSendOptions {
  /**
   * Reuse an existing message instead of creating a new one. Enqueuing the
   * same key twice keeps a single entry, so duplicate clicks never produce
   * duplicate deliveries.
   */
  key?: string
  /**
   * Override the default time to live for this message, in milliseconds.
   * `0` means the message never expires.
   */
  ttl?: number
}

export interface UseOutboxOptions<T = unknown> extends ConfigurableWindow {
  /**
   * `localStorage` key used to persist the outbox. Every tab using the same
   * key shares a single queue.
   *
   * @default 'vueuse-outbox'
   */
  storageKey?: string
  /**
   * Maximum number of pending messages. Once full, `send` returns `false`
   * and the caller is notified through `onOverflow` instead of growing
   * without bounds.
   *
   * @default 100
   */
  max?: number
  /**
   * Default time to live of a message, in milliseconds. Messages still
   * pending when they expire are dropped without ever being sent.
   * `0` means messages never expire.
   *
   * @default 0
   */
  ttl?: number
  /**
   * Delay before retrying a failed message, in milliseconds. Only one tab
   * flushes the queue at a time, so retries cannot fan out into a storm.
   *
   * @default 1000
   */
  retryDelay?: number
  /**
   * Delivers a message. Resolve (or return) on success, throw to retry.
   */
  sender: (message: UseOutboxMessage<T>) => Awaitable<void>
  /**
   * Called when the outbox is full and a new message could not be stored.
   */
  onOverflow?: (data: T) => void
  /**
   * Called when a message is dropped because it expired.
   */
  onExpired?: (message: UseOutboxMessage<T>) => void
  /**
   * Called when persisted data cannot be parsed. The corrupted entry is
   * discarded instead of being resent forever.
   */
  onCorrupted?: (raw: string) => void
}

export interface UseOutboxReturn<T = unknown> {
  /**
   * Pending messages, oldest first. Shared and reactive in every tab.
   */
  messages: ShallowRef<UseOutboxMessage<T>[]>
  /**
   * Enqueue a message for reliable delivery. Returns `false` when the
   * outbox is full and the message was rejected.
   */
  send: (data: T, options?: UseOutboxSendOptions) => boolean
  /**
   * Try to deliver pending messages now. Safe to call from several tabs:
   * only the tab that wins the lock actually sends.
   */
  flush: () => Promise<void>
  /**
   * Remove a pending message by id.
   */
  remove: (id: string) => void
  /**
   * Drop every pending message.
   */
  clear: () => void
}

interface PersistedOutbox<T> {
  version: 1
  rev: number
  messages: UseOutboxMessage<T>[]
}

const DEFAULT_STORAGE_KEY = 'vueuse-outbox'
const DEFAULT_MAX = 100
const DEFAULT_RETRY_DELAY = 1000
const LOCK_TTL = 5_000

function createId(window: Window | undefined) {
  if (window?.crypto?.randomUUID)
    return window.crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Persistent, cross-tab outbox for reliable message delivery.
 *
 * Messages are accepted even while the connection is down and survive a
 * page reload. All tabs sharing the same storage key work on one FIFO
 * queue, each message is delivered at most once, the queue is bounded, and
 * corrupted or expired entries are dropped instead of being resent.
 *
 * @see https://vueuse.org/useOutbox
 * @param options
 */
export function useOutbox<T = unknown>(options: UseOutboxOptions<T>): UseOutboxReturn<T> {
  const {
    window = defaultWindow,
    storageKey = DEFAULT_STORAGE_KEY,
    max = DEFAULT_MAX,
    ttl = 0,
    retryDelay = DEFAULT_RETRY_DELAY,
    sender,
    onOverflow,
    onExpired,
    onCorrupted,
  } = options

  const messages = shallowRef<UseOutboxMessage<T>[]>([])
  const storage = window?.localStorage
  const ownerId = createId(window)
  const channel = typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel(`${storageKey}-outbox`)
    : undefined

  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let flushing = false
  let restartRequested = false
  let flushInFlight: Promise<void> | undefined
  let disposed = false
  let lastRev = -1
  const pendingClaims = new Set<string>()

  const broadcast = (type: string, id?: string) => {
    channel?.postMessage({ type, id })
  }

  channel?.addEventListener('message', (event: MessageEvent) => {
    if (event.data?.type === 'claim' && typeof event.data?.id === 'string')
      pendingClaims.add(event.data.id)
    refresh()
    if (event.data?.type === 'add' || event.data?.type === 'release')
      scheduleFlush()
  })

  const pruneExpired = (list: UseOutboxMessage<T>[], now = Date.now()) =>
    list.filter(message => message.expiresAt <= 0 || message.expiresAt > now)

  const reportExpired = (list: UseOutboxMessage<T>[], now = Date.now()) => {
    for (const message of list) {
      if (message.expiresAt > 0 && message.expiresAt <= now)
        onExpired?.(message)
    }
  }

  function load(): { rev: number, messages: UseOutboxMessage<T>[] } {
    if (!storage)
      return { rev: -1, messages: [] }
    const raw = storage.getItem(storageKey)
    if (raw == null)
      return { rev: -1, messages: [] }
    try {
      const parsed = JSON.parse(raw) as PersistedOutbox<T>
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages))
        throw new Error('invalid outbox payload')
      const valid = parsed.messages
        .filter((message): message is UseOutboxMessage<T> => {
          return !!message
            && typeof message.id === 'string'
            && typeof message.createdAt === 'number'
            && typeof message.expiresAt === 'number'
            && typeof message.attempts === 'number'
            && typeof message.lockedUntil === 'number'
        })
        .map(message => ({
          ...message,
          ownerId: typeof message.ownerId === 'string' ? message.ownerId : '',
        }))
      return { rev: typeof parsed.rev === 'number' ? parsed.rev : -1, messages: valid }
    }
    catch {
      onCorrupted?.(raw)
      storage.removeItem(storageKey)
      lastRev = -1
      return { rev: -1, messages: [] }
    }
  }

  function refresh() {
    const now = Date.now()
    const loaded = load()
    reportExpired(loaded.messages, now)
    const kept = pruneExpired(loaded.messages, now)
    lastRev = loaded.rev
    messages.value = kept
    if (kept.length !== loaded.messages.length && storage) {
      lastRev = loaded.rev + 1
      storage.setItem(storageKey, JSON.stringify({
        version: 1,
        rev: lastRev,
        messages: kept,
      } satisfies PersistedOutbox<T>))
    }
  }

  /**
   * Optimistic write: only succeeds when no other tab has bumped the
   * storage revision since we read it. On a lost race the local state is
   * refreshed from storage and the caller retries.
   */
  function commit(next: UseOutboxMessage<T>[], expectedRev: number): boolean {
    if (storage) {
      const currentRaw = storage.getItem(storageKey)
      if (currentRaw != null) {
        try {
          const current = JSON.parse(currentRaw) as PersistedOutbox<T>
          if (typeof current.rev === 'number' && current.rev !== expectedRev) {
            refresh()
            return false
          }
        }
        catch {
          refresh()
          return false
        }
      }
      else if (expectedRev !== -1) {
        refresh()
        return false
      }
    }

    messages.value = next
    if (storage) {
      lastRev = expectedRev + 1
      storage.setItem(storageKey, JSON.stringify({
        version: 1,
        rev: lastRev,
        messages: next,
      } satisfies PersistedOutbox<T>))
    }
    return true
  }

  function sync() {
    if (!storage)
      return
    const raw = storage.getItem(storageKey)
    let rev: number
    try {
      rev = (JSON.parse(raw ?? 'null') as PersistedOutbox<T> | null)?.rev ?? -1
    }
    catch {
      rev = -2
    }
    if (rev === lastRev)
      return
    refresh()
    scheduleFlush()
  }

  function scheduleFlush(delay = 0) {
    if (retryTimer != null || flushing || disposed)
      return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      flush()
    }, delay)
  }

  async function run() {
    flushing = true
    try {
      const active = () => !disposed
      do {
        restartRequested = false
        while (active()) {
          const now = Date.now()
          const { rev, messages: loaded } = load()
          reportExpired(loaded, now)
          let list = pruneExpired(loaded, now)

          if (list.length !== loaded.length) {
            if (commit(list, rev))
              break
            continue
          }

          const message = list.find(item => item.ownerId === ownerId
            || (item.ownerId === ''
              && item.lockedUntil <= now
              && !pendingClaims.has(item.id)))
          if (!message)
            break

          pendingClaims.add(message.id)
          broadcast('claim', message.id)
          const locked: UseOutboxMessage<T> = {
            ...message,
            attempts: message.attempts + 1,
            lockedUntil: now + LOCK_TTL,
            ownerId,
          }
          list = list.map(item => item.id === message.id ? locked : item)
          if (!commit(list, rev)) {
            pendingClaims.delete(message.id)
            continue
          }
          pendingClaims.delete(message.id)

          try {
            await sender(locked)
            if (!active())
              return
            sync()
            const afterNow = Date.now()
            const after = load()
            reportExpired(after.messages, afterNow)
            const remaining = pruneExpired(after.messages, afterNow)
              .filter(item => item.id !== message.id)
            if (!commit(remaining, after.rev))
              continue
            broadcast('done', message.id)
          }
          catch {
            if (!active())
              return
            const backoffUntil = Date.now() + retryDelay
            const failed = load()
            const unlocked = failed.messages.map((item) => {
              if (item.id !== message.id)
                return item
              return { ...item, lockedUntil: backoffUntil, ownerId: '' }
            })
            if (!commit(unlocked, failed.rev))
              sync()
            broadcast('release', message.id)
            return
          }
        }
      } while (restartRequested && active())
    }
    finally {
      flushing = false
      refresh()
      const now = Date.now()
      const pending = messages.value
        .filter(item => item.ownerId === '' && item.attempts > 0 && item.lockedUntil > now)
      if (pending.length)
        scheduleFlush(Math.min(...pending.map(item => item.lockedUntil - now)))
    }
  }

  function flush(): Promise<void> {
    if (flushing) {
      restartRequested = true
      return flushInFlight ?? Promise.resolve()
    }
    if (flushInFlight) {
      const stale = flushInFlight
      return stale.then(() => {
        return flush()
      })
    }

    const promise = run()
    flushInFlight = promise
    promise.finally(() => {
      if (flushInFlight === promise)
        flushInFlight = undefined
    })
    return promise
  }

  function send(data: T, sendOptions: UseOutboxSendOptions = {}): boolean {
    const now = Date.now()
    const { rev, messages: loaded } = load()
    reportExpired(loaded, now)
    const list = pruneExpired(loaded, now)

    if (sendOptions.key) {
      const existing = list.find(message => message.id === sendOptions.key)
      if (existing) {
        commit(list, rev)
        scheduleFlush()
        return true
      }
    }

    if (list.length >= max) {
      onOverflow?.(data)
      return false
    }

    const messageTtl = sendOptions.ttl ?? ttl
    const message: UseOutboxMessage<T> = {
      id: sendOptions.key ?? createId(window),
      data,
      createdAt: now,
      expiresAt: messageTtl > 0 ? now + messageTtl : 0,
      attempts: 0,
      lockedUntil: 0,
      ownerId: '',
    }
    if (!commit([...list, message], rev)) {
      onOverflow?.(data)
      return false
    }
    broadcast('add', message.id)
    scheduleFlush()
    return true
  }

  function remove(id: string) {
    const { rev, messages: list } = load()
    if (commit(list.filter(message => message.id !== id), rev))
      broadcast('remove', id)
  }

  function clear() {
    const { rev } = load()
    if (commit([], rev))
      broadcast('clear')
  }

  if (window)
    window.addEventListener('storage', sync)

  refresh()
  if (messages.value.some(message => message.lockedUntil <= Date.now()))
    scheduleFlush()

  function cleanup() {
    disposed = true
    if (retryTimer != null)
      clearTimeout(retryTimer)
    channel?.close()
    window?.removeEventListener('storage', sync)
  }
  tryOnScopeDispose(cleanup)

  return {
    messages,
    send,
    flush,
    remove,
    clear,
  }
}
