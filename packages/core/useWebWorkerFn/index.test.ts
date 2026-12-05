import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope } from 'vue'
import { useWebWorkerFn } from './index'

class MockWorker {
  static instances: MockWorker[] = []

  onmessage: ((e: MessageEvent) => void) | null = null
  onerror: ((e: ErrorEvent) => void) | null = null
  terminated = false
  messages: any[] = []

  constructor(public url: string) {
    MockWorker.instances.push(this)
  }

  postMessage(data: any) {
    this.messages.push(data)
  }

  terminate() {
    this.terminated = true
  }
}

function settle(promise: Promise<any>) {
  promise.catch(() => {})
  return Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    new Promise(resolve => queueMicrotask(() => queueMicrotask(() => resolve('pending')))),
  ])
}

function emitSuccess(worker: MockWorker, value: any) {
  worker.onmessage!({ data: ['SUCCESS', value] } as MessageEvent)
}

function emitError(worker: MockWorker, value: any) {
  worker.onmessage!({ data: ['ERROR', value] } as MessageEvent)
}

describe('useWebWorkerFn', () => {
  beforeEach(() => {
    MockWorker.instances = []
    vi.stubGlobal('Worker', MockWorker)
    vi.stubGlobal('URL', Object.assign(Object.create(URL), {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL: () => {},
    }))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('should resolve and terminate the worker on success', async () => {
    const { workerFn, workerStatus } = useWebWorkerFn((value: number) => value)

    const promise = workerFn(1)
    expect(workerStatus.value).toBe('RUNNING')

    emitSuccess(MockWorker.instances[0], 42)

    await expect(promise).resolves.toBe(42)
    expect(workerStatus.value).toBe('SUCCESS')
    expect(MockWorker.instances[0].terminated).toBe(true)
  })

  it('should reject when the worker reports an error', async () => {
    const { workerFn, workerStatus } = useWebWorkerFn((value: number) => value)

    const promise = workerFn(1)
    emitError(MockWorker.instances[0], new Error('boom'))

    await expect(promise).rejects.toThrow('boom')
    expect(workerStatus.value).toBe('ERROR')
    expect(MockWorker.instances[0].terminated).toBe(true)
  })

  it('should reject the pending promise when the timeout expires', async () => {
    vi.useFakeTimers()
    const { workerFn, workerStatus } = useWebWorkerFn((value: number) => value, { timeout: 100 })

    const promise = workerFn(1)
    vi.advanceTimersByTime(100)

    expect(workerStatus.value).toBe('TIMEOUT_EXPIRED')
    expect(MockWorker.instances[0].terminated).toBe(true)
    vi.useRealTimers()
    await expect(settle(promise)).resolves.toBe('rejected')
  })

  it('should reject the pending promise on manual termination', async () => {
    const { workerFn, workerTerminate, workerStatus } = useWebWorkerFn((value: number) => value)

    const promise = workerFn(1)
    workerTerminate()

    expect(workerStatus.value).toBe('PENDING')
    await expect(settle(promise)).resolves.toBe('rejected')
  })

  it('should reject the pending promise when the scope is disposed', async () => {
    const scope = effectScope()
    const promise = scope.run(() => {
      const { workerFn } = useWebWorkerFn((value: number) => value)
      return workerFn(1)
    })!

    scope.stop()

    expect(MockWorker.instances[0].terminated).toBe(true)
    await expect(settle(promise)).resolves.toBe('rejected')
  })

  it('should not reject an already resolved promise on termination', async () => {
    const { workerFn, workerTerminate } = useWebWorkerFn((value: number) => value)

    const promise = workerFn(1)
    emitSuccess(MockWorker.instances[0], 42)
    workerTerminate()

    await expect(promise).resolves.toBe(42)
  })

  it('should queue calls and start the next worker only after the previous one settles', async () => {
    const { workerFn, workerStatus } = useWebWorkerFn((value: number) => value)

    const first = workerFn(1)
    const second = workerFn(2)

    expect(MockWorker.instances).toHaveLength(1)
    expect(MockWorker.instances[0].messages).toEqual([[[1]]])

    emitSuccess(MockWorker.instances[0], 'first')
    await expect(first).resolves.toBe('first')

    expect(workerStatus.value).toBe('RUNNING')
    expect(MockWorker.instances).toHaveLength(2)
    expect(MockWorker.instances[1].messages).toEqual([[[2]]])

    emitSuccess(MockWorker.instances[1], 'second')
    await expect(second).resolves.toBe('second')
    expect(workerStatus.value).toBe('SUCCESS')
  })

  it('should continue with queued calls after the current call fails', async () => {
    const { workerFn } = useWebWorkerFn((value: number) => value)

    const first = workerFn(1)
    const second = workerFn(2)

    MockWorker.instances[0].onerror!({ preventDefault() {}, error: new Error('broken') } as ErrorEvent)

    await expect(first).rejects.toMatchObject({ error: new Error('broken') })
    expect(MockWorker.instances[0].terminated).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)

    emitSuccess(MockWorker.instances[1], 'second')
    await expect(second).resolves.toBe('second')
  })

  it('should only cancel the current call and keep queued calls running', async () => {
    const { workerFn, workerTerminate, workerStatus } = useWebWorkerFn((value: number) => value)

    const first = workerFn(1)
    const second = workerFn(2)

    workerTerminate()

    await expect(settle(first)).resolves.toBe('rejected')
    expect(MockWorker.instances[0].terminated).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)
    expect(workerStatus.value).toBe('RUNNING')

    emitSuccess(MockWorker.instances[1], 'second')
    await expect(second).resolves.toBe('second')
  })

  it('should recover from a broken worker connection for queued calls', async () => {
    const { workerFn } = useWebWorkerFn((value: number) => value)

    const first = workerFn(1)
    const second = workerFn(2)

    MockWorker.instances[0].postMessage = () => {
      throw new Error('connection lost')
    }
    MockWorker.instances[0].onerror!({ preventDefault() {}, error: new Error('connection lost') } as ErrorEvent)

    await expect(first).rejects.toBeDefined()
    expect(MockWorker.instances[0].terminated).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)

    emitSuccess(MockWorker.instances[1], 'second')
    await expect(second).resolves.toBe('second')
  })

  it('should start queued calls after a timeout expires', async () => {
    vi.useFakeTimers()
    const { workerFn } = useWebWorkerFn((value: number) => value, { timeout: 100 })

    const first = workerFn(1)
    const second = workerFn(2)

    vi.advanceTimersByTime(100)

    await expect(settle(first)).resolves.toBe('rejected')
    expect(MockWorker.instances[0].terminated).toBe(true)
    expect(MockWorker.instances).toHaveLength(2)

    emitSuccess(MockWorker.instances[1], 'second')
    await expect(second).resolves.toBe('second')
  })

  it('should reject queued calls when the scope is disposed', async () => {
    const scope = effectScope()
    const [first, second] = scope.run(() => {
      const { workerFn } = useWebWorkerFn((value: number) => value)
      return [workerFn(1), workerFn(2)] as const
    })!

    scope.stop()

    await expect(settle(first)).resolves.toBe('rejected')
    await expect(settle(second)).resolves.toBe('rejected')
  })
})
