import type { UseOutboxOptions, UseOutboxReturn } from './index'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useSetup } from '../../.test'
import { useOutbox } from './index'

const STORAGE_KEY = 'test-outbox'

function createOutbox(options: Partial<UseOutboxOptions<string>> = {}) {
  const sender = vi.fn(options.sender ?? (async () => {}))
  let api!: UseOutboxReturn<string>
  const vm = useSetup(() => {
    api = useOutbox<string>({
      ...options,
      storageKey: STORAGE_KEY,
      sender,
      retryDelay: 1000,
    })
    return { api }
  })
  return { vm, api, sender }
}

describe('useOutbox push pipeline', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  it('should be defined', () => {
    expect(useOutbox).toBeDefined()
  })

  it('keeps messages when the link is down and delivers them once the link is back', async () => {
    const failing = createOutbox({
      sender: () => Promise.reject(new Error('link down')),
    })

    failing.api.send('hello')
    await failing.api.flush()
    expect(failing.sender).toHaveBeenCalled()
    expect(failing.api.messages.value).toHaveLength(1)
    failing.vm.unmount()

    vi.advanceTimersByTime(5_001)
    const recovered = createOutbox({
      sender: vi.fn(async () => {}),
    })
    await recovered.api.flush()

    expect(recovered.sender).toHaveBeenCalledOnce()
    expect(recovered.sender.mock.calls[0][0].data).toBe('hello')
    expect(recovered.api.messages.value).toHaveLength(0)
    recovered.vm.unmount()
  })

  it('survives a page reload and keeps FIFO order', async () => {
    const first = createOutbox()
    first.api.send('one')
    first.api.send('two')
    first.api.send('three')
    first.vm.unmount()

    const reloaded = createOutbox()
    await reloaded.api.flush()

    expect(reloaded.sender.mock.calls.map(call => call[0].data)).toEqual(['one', 'two', 'three'])
    reloaded.vm.unmount()
  })

  it('shares one queue between tabs and sends each message only once', async () => {
    const tabA = createOutbox()
    const tabB = createOutbox()

    tabA.api.send('from-a')
    tabB.api.send('from-b')

    await Promise.all([tabA.api.flush(), tabB.api.flush()])
    await Promise.all([tabA.api.flush(), tabB.api.flush()])

    const delivered = [
      ...tabA.sender.mock.calls,
      ...tabB.sender.mock.calls,
    ].map(call => call[0].data).sort()
    expect(delivered).toEqual(['from-a', 'from-b'])
    expect(tabA.api.messages.value).toHaveLength(0)
    expect(tabB.api.messages.value).toHaveLength(0)

    tabA.vm.unmount()
    tabB.vm.unmount()
  })

  it('dedupes messages enqueued with the same key', async () => {
    const outbox = createOutbox()
    outbox.api.send('click', { key: 'operator-save' })
    outbox.api.send('click', { key: 'operator-save' })

    expect(outbox.api.messages.value).toHaveLength(1)
    await outbox.api.flush()

    expect(outbox.sender).toHaveBeenCalledOnce()
    outbox.vm.unmount()
  })

  it('rejects new messages once the queue is full and tells the caller', async () => {
    const onOverflow = vi.fn()
    const outbox = createOutbox({ max: 2, onOverflow })

    expect(outbox.api.send('a')).toBe(true)
    expect(outbox.api.send('b')).toBe(true)
    expect(outbox.api.send('c')).toBe(false)

    expect(outbox.api.messages.value).toHaveLength(2)
    expect(onOverflow).toHaveBeenCalledWith('c')
    await outbox.api.flush()
    expect(outbox.api.messages.value).toHaveLength(0)

    expect(outbox.api.send('d')).toBe(true)
    outbox.vm.unmount()
  })

  it('drops corrupted storage instead of resending it', () => {
    localStorage.setItem(STORAGE_KEY, '{not-valid-json')
    const onCorrupted = vi.fn()
    const outbox = createOutbox({ onCorrupted })

    expect(outbox.api.messages.value).toHaveLength(0)
    expect(onCorrupted).toHaveBeenCalledWith('{not-valid-json')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    outbox.vm.unmount()
  })

  it('drops half-written records while keeping the valid ones', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 1,
      messages: [
        { id: 'good', data: 'ok', createdAt: 1, expiresAt: 0, attempts: 0, lockedUntil: 0 },
        { id: 'broken', data: 'ok' },
      ],
    }))
    const outbox = createOutbox()

    expect(outbox.api.messages.value.map(message => message.id)).toEqual(['good'])
    outbox.vm.unmount()
  })

  it('drops expired messages without sending them', async () => {
    const onExpired = vi.fn()
    const outbox = createOutbox({
      onExpired,
      sender: vi.fn()
        .mockRejectedValueOnce(new Error('down'))
        .mockResolvedValueOnce(undefined),
    })

    outbox.api.send('stale', { ttl: 100 })
    await outbox.api.flush()
    expect(outbox.sender).toHaveBeenCalledOnce()
    expect(outbox.api.messages.value).toHaveLength(1)
    vi.advanceTimersByTime(101)
    await outbox.api.flush()

    expect(outbox.sender).toHaveBeenCalledOnce()
    expect(outbox.api.messages.value).toHaveLength(0)
    expect(onExpired).toHaveBeenCalledOnce()
    outbox.vm.unmount()
  })

  it('drops messages that expired while the tab was offline', () => {
    const outboxA = createOutbox()
    outboxA.api.send('stale', { ttl: 100 })
    outboxA.vm.unmount()

    vi.advanceTimersByTime(101)
    const onExpired = vi.fn()
    const outboxB = createOutbox({ onExpired })

    expect(outboxB.api.messages.value).toHaveLength(0)
    expect(onExpired).toHaveBeenCalledOnce()
    outboxB.vm.unmount()
  })

  it('retries failed messages with a delay instead of hammering the link', async () => {
    const sender = vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValueOnce(undefined)
    const outbox = createOutbox({ sender, retryDelay: 1000 })

    outbox.api.send('retry-me')
    await outbox.api.flush()
    expect(sender).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(sender).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(sender).toHaveBeenCalledTimes(2)
    expect(outbox.api.messages.value).toHaveLength(0)
    outbox.vm.unmount()
  })

  it('coordinates retries across tabs so only one tab retries at a time', async () => {
    const senderA = vi.fn(() => Promise.reject(new Error('down')))
    const senderB = vi.fn(() => Promise.reject(new Error('down')))
    const tabA = createOutbox({ sender: senderA })
    const tabB = createOutbox({ sender: senderB })

    tabA.api.send('guarded')
    await tabA.api.flush()

    expect(senderA).toHaveBeenCalledOnce()
    expect(senderB).not.toHaveBeenCalled()

    // Nothing retries before the backoff window elapses.
    await vi.advanceTimersByTimeAsync(999)
    expect(senderA).toHaveBeenCalledOnce()
    expect(senderB).not.toHaveBeenCalled()

    // Exactly one tab performs the retry, on the backoff schedule.
    await vi.advanceTimersByTimeAsync(1)
    const attempts = senderA.mock.calls.length + senderB.mock.calls.length
    expect(attempts).toBe(2)
    expect(tabA.api.messages.value[0].attempts).toBe(2)

    tabA.vm.unmount()
    tabB.vm.unmount()
  })
})
