/* this implementation is a vue port of https://github.com/alewin/useWorker by Alessio Koci */

import type { ShallowRef } from 'vue'
import type { ConfigurableWindow } from '../_configurable'
import { tryOnScopeDispose } from '@vueuse/shared'
import { shallowRef } from 'vue'
import { defaultWindow } from '../_configurable'
import createWorkerBlobUrl from './lib/createWorkerBlobUrl'

export type WebWorkerStatus
  = | 'PENDING'
    | 'SUCCESS'
    | 'RUNNING'
    | 'ERROR'
    | 'TIMEOUT_EXPIRED'

export interface UseWebWorkerOptions extends ConfigurableWindow {
  /**
   * Number of milliseconds before killing the worker
   *
   * @default undefined
   */
  timeout?: number
  /**
   * An array that contains the external dependencies needed to run the worker
   */
  dependencies?: string[]
  /**
   * An array that contains the local dependencies needed to run the worker
   */
  localDependencies?: Function[]
}

export interface UseWebWorkerFnReturn<T extends (...fnArgs: any[]) => any> {
  workerFn: (...fnArgs: Parameters<T>) => Promise<ReturnType<T>>
  workerStatus: ShallowRef<WebWorkerStatus>
  workerTerminate: (status?: WebWorkerStatus) => void
}

interface WorkerJob<T extends (...fnArgs: any[]) => any> {
  args: Parameters<T>
  promise: Promise<ReturnType<T>>
  resolve: (result: ReturnType<T>) => void
  reject: (result?: any) => void
  settled: boolean
}

/**
 * Run expensive function without blocking the UI, using a simple syntax that makes use of Promise.
 *
 * @see https://vueuse.org/useWebWorkerFn
 * @param fn
 * @param options
 */
export function useWebWorkerFn<T extends (...fnArgs: any[]) => any>(fn: T, options: UseWebWorkerOptions = {}): UseWebWorkerFnReturn<T> {
  const {
    dependencies = [],
    localDependencies = [],
    timeout,
    window = defaultWindow,
  } = options

  let worker: (Worker & { _url?: string }) | undefined
  let currentJob: WorkerJob<T> | undefined
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  const queue: WorkerJob<T>[] = []
  const workerStatus = shallowRef<WebWorkerStatus>('PENDING')
  const timerHost = window ?? globalThis
  const setTimer = timerHost.setTimeout.bind(timerHost) as typeof setTimeout
  const clearTimer = timerHost.clearTimeout.bind(timerHost) as typeof clearTimeout

  const createTerminatedError = (status: WebWorkerStatus) => new Error(`[useWebWorkerFn] worker terminated with status: ${status}`)

  const clearCurrentTimeout = () => {
    if (timeoutId !== undefined) {
      clearTimer(timeoutId)
      timeoutId = undefined
    }
  }

  const terminateWorker = () => {
    if (worker) {
      worker.terminate()
      if (worker._url)
        URL.revokeObjectURL(worker._url)
      worker = undefined
    }
    clearCurrentTimeout()
  }

  let finishCurrentJob: (job: WorkerJob<T>, status: WebWorkerStatus, settle: () => void) => void
  let startNextJob: () => void

  const generateWorker = (job: WorkerJob<T>) => {
    const blobUrl = createWorkerBlobUrl(fn, dependencies, localDependencies)
    const newWorker: Worker & { _url?: string } = new Worker(blobUrl)
    newWorker._url = blobUrl

    newWorker.onmessage = (e: MessageEvent) => {
      if (currentJob !== job)
        return

      const [status, result] = e.data as [WebWorkerStatus, ReturnType<T>]

      if (status === 'SUCCESS')
        finishCurrentJob(job, status, () => job.resolve(result))
      else
        finishCurrentJob(job, 'ERROR', () => job.reject(result))
    }

    newWorker.onerror = (e: ErrorEvent) => {
      if (currentJob !== job)
        return

      e.preventDefault?.()
      finishCurrentJob(job, 'ERROR', () => job.reject(e))
    }

    return newWorker
  }

  finishCurrentJob = (job, status, settle) => {
    if (currentJob !== job)
      return

    currentJob = undefined
    terminateWorker()
    workerStatus.value = status

    if (!job.settled) {
      job.settled = true
      settle()
    }

    startNextJob()
  }

  startNextJob = () => {
    if (disposed || currentJob)
      return

    const job = queue.shift()
    if (!job)
      return

    currentJob = job
    workerStatus.value = 'RUNNING'

    try {
      worker = generateWorker(job)

      if (timeout) {
        timeoutId = setTimer(() => {
          finishCurrentJob(job, 'TIMEOUT_EXPIRED', () => job.reject(createTerminatedError('TIMEOUT_EXPIRED')))
        }, timeout)
      }

      worker.postMessage([[...job.args]])
    }
    catch (error) {
      finishCurrentJob(job, 'ERROR', () => job.reject(error))
    }
  }

  const workerFn = (...fnArgs: Parameters<T>) => {
    let resolve!: (result: ReturnType<T>) => void
    let reject!: (result?: any) => void
    const promise = new Promise<ReturnType<T>>((_resolve, _reject) => {
      resolve = _resolve
      reject = _reject
    })
    const job: WorkerJob<T> = {
      args: fnArgs,
      promise,
      resolve,
      reject,
      settled: false,
    }

    if (disposed) {
      job.settled = true
      reject(createTerminatedError('PENDING'))
      return promise
    }

    queue.push(job)
    startNextJob()

    return promise
  }

  const workerTerminate = (status: WebWorkerStatus = 'PENDING') => {
    const job = currentJob
    if (!job) {
      startNextJob()
      return
    }

    finishCurrentJob(job, status, () => job.reject(createTerminatedError(status)))
  }

  tryOnScopeDispose(() => {
    if (disposed)
      return

    disposed = true
    const hadActiveWorker = !!currentJob || !!worker
    const job = currentJob

    currentJob = undefined
    terminateWorker()
    if (hadActiveWorker)
      workerStatus.value = 'PENDING'

    if (job && !job.settled) {
      job.settled = true
      job.reject(createTerminatedError('PENDING'))
    }

    while (queue.length) {
      const queuedJob = queue.shift()!
      if (!queuedJob.settled) {
        queuedJob.settled = true
        queuedJob.reject(createTerminatedError('PENDING'))
      }
    }
  })

  return {
    workerFn,
    workerStatus,
    workerTerminate,
  }
}
