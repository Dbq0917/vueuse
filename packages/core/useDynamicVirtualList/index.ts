import type { ComputedRef, MaybeRef, Ref, ShallowRef, StyleValue } from 'vue'
import type { ConfigurableWindow } from '../_configurable'
import { tryOnScopeDispose } from '@vueuse/shared'
import { computed, ref as deepRef, reactive, shallowRef, watch } from 'vue'
import { defaultWindow } from '../_configurable'
import { useElementSize } from '../useElementSize'
import { useEventListener } from '../useEventListener'

export type UseDynamicVirtualListItemKey = string | number

export interface UseDynamicVirtualListOptions<T = any> extends ConfigurableWindow {
  /**
   * the estimated height of an item before it has been measured, used for
   * items that have not been rendered (or restored from storage) yet
   *
   * @default 50
   */
  estimatedItemHeight?: number

  /**
   * the extra buffer items outside of the view area
   *
   * @default 5
   */
  overscan?: number

  /**
   * resolves a stable identity for an item, either a key of the item or a
   * function returning a unique key. Stable keys are required to keep the
   * scroll position anchored to the item being viewed when items are
   * inserted before it, and to persist measured heights per item
   *
   * @default item => index of the item
   */
  itemKey?: keyof T | ((item: T, index: number) => UseDynamicVirtualListItemKey)

  /**
   * when set, measured item heights are persisted to `localStorage` under
   * `${persistKey}:${itemKey}` (one entry per item) so they can be reused
   * after a reload and are synchronized across tabs. Entries are read and
   * written independently, so a corrupted entry only invalidates itself
   *
   * @default undefined
   */
  persistKey?: string
}

export interface UseDynamicVirtualListItem<T> {
  data: T
  index: number
  key: UseDynamicVirtualListItemKey
  /**
   * the height currently used for this item, either its measured height or
   * the estimated height if it has not been measured yet
   */
  size: number
  /**
   * the distance of this item's top edge from the top of the list
   */
  offsetTop: number
}

export interface UseDynamicVirtualListScrollToOptions {
  behavior?: ScrollBehavior
  block?: ScrollLogicalPosition
}

export interface UseDynamicVirtualListReturn<T> {
  list: Ref<UseDynamicVirtualListItem<T>[]>
  /**
   * the total height of the list, derived from the measured (or estimated)
   * height of every item
   */
  totalHeight: ComputedRef<number>
  scrollTo: (index: number, options?: UseDynamicVirtualListScrollToOptions) => void
  /**
   * measures the rendered height of an item and keeps it up to date with a
   * `ResizeObserver`, intended to be used as the item's `:ref` callback
   */
  measureItem: (key: UseDynamicVirtualListItemKey, el: HTMLElement | null | undefined) => void
  /**
   * records the height of an item directly, useful when the height is known
   * without measuring a DOM element
   */
  setItemSize: (key: UseDynamicVirtualListItemKey, size: number) => void

  containerProps: {
    ref: ShallowRef<HTMLElement | null>
    onScroll: () => void
    style: StyleValue
  }
  wrapperProps: ComputedRef<{
    style: {
      width: string
      height: string
      marginTop: string
    }
  }>
}

const defaultScrollToOptions: UseDynamicVirtualListScrollToOptions = { behavior: 'auto', block: 'start' }

function isValidSize(size: number): boolean {
  return Number.isFinite(size) && size > 0
}

/**
 * Virtual list for items with dynamic, unknown heights. The total height
 * grows with the measured heights of the items, each item is positioned by
 * its own height, and the scroll position stays anchored to the item being
 * viewed when items are inserted before it.
 *
 * Please consider using [`@tanstack/vue-virtual`](https://tanstack.com/virtual/v3/docs/framework/vue/vue-virtual) if you are looking for more features.
 */
export function useDynamicVirtualList<T = any>(list: MaybeRef<readonly T[]>, options: UseDynamicVirtualListOptions<T> = {}): UseDynamicVirtualListReturn<T> {
  const {
    estimatedItemHeight = 50,
    overscan = 5,
    itemKey,
    persistKey,
    window = defaultWindow,
  } = options

  const containerRef = shallowRef<HTMLElement | null>(null)
  const containerSize = useElementSize(containerRef)

  const currentList: Ref<UseDynamicVirtualListItem<T>[]> = deepRef([])
  const source = shallowRef(list) as ShallowRef<readonly T[]>

  const state = deepRef({ start: 0, end: 10 })

  const getKey = (item: T, index: number): UseDynamicVirtualListItemKey => {
    if (itemKey == null)
      return index
    if (typeof itemKey === 'function')
      return itemKey(item, index)
    const value = (item as any)?.[itemKey]
    return (typeof value === 'string' || typeof value === 'number') ? value : index
  }

  const keys = computed(() => source.value.map((item, index) => getKey(item, index)))

  // measured heights, keyed by `String(itemKey)` so numeric and string keys
  // resolve to the same entry, including entries restored from storage
  const measuredSizes = reactive(new Map<string, number>())

  const getSize = (key: UseDynamicVirtualListItemKey) => measuredSizes.get(String(key)) ?? estimatedItemHeight

  // offsets[i] is the distance of item i's top edge from the top of the
  // list, offsets[length] is the total height
  const offsets = computed(() => {
    const result: number[] = Array.from({ length: keys.value.length + 1 })
    result[0] = 0
    for (let i = 0; i < keys.value.length; i++)
      result[i + 1] = result[i] + getSize(keys.value[i])
    return result
  })

  const totalHeight = computed(() => offsets.value[offsets.value.length - 1] ?? 0)

  // --- persistence -------------------------------------------------------

  const storagePrefix = persistKey ? `${persistKey}:` : null

  const readPersistedSizes = () => {
    if (!storagePrefix || !window)
      return
    try {
      const storage = window.localStorage
      for (let i = 0; i < storage.length; i++) {
        const storageKey = storage.key(i)
        if (!storageKey || !storageKey.startsWith(storagePrefix))
          continue
        // each entry is validated on its own: a corrupted or half-written
        // entry is discarded without affecting the others
        const size = Number(storage.getItem(storageKey))
        if (isValidSize(size))
          measuredSizes.set(storageKey.slice(storagePrefix.length), size)
      }
    }
    catch {
      // storage unavailable (e.g. disabled cookies), ignore
    }
  }

  const persistSize = (key: string, size: number) => {
    if (!storagePrefix || !window)
      return
    try {
      window.localStorage.setItem(`${storagePrefix}${key}`, String(size))
    }
    catch {
      // storage full or unavailable, ignore
    }
  }

  readPersistedSizes()

  if (storagePrefix && window) {
    // keep heights in sync with other tabs writing to the same storage
    useEventListener(window, 'storage', (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage)
        return
      if (!event.key || !event.key.startsWith(storagePrefix))
        return
      const key = event.key.slice(storagePrefix.length)
      if (event.newValue == null) {
        measuredSizes.delete(key)
      }
      else {
        const size = Number(event.newValue)
        if (!isValidSize(size))
          return
        measuredSizes.set(key, size)
      }
    })
  }

  // --- measurement -------------------------------------------------------

  const setItemSize = (key: UseDynamicVirtualListItemKey, size: number) => {
    if (!isValidSize(size))
      return
    const normalizedKey = String(key)
    if (measuredSizes.get(normalizedKey) === size)
      return
    measuredSizes.set(normalizedKey, size)
    persistSize(normalizedKey, size)
  }

  const observedElements = new Map<Element, string>()
  const elementByKey = new Map<string, Element>()
  const resizeObserver = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver((entries) => {
        for (const entry of entries) {
          const key = observedElements.get(entry.target)
          if (key == null)
            continue
          const borderBoxSize = entry.borderBoxSize?.[0]
          setItemSize(key, borderBoxSize ? borderBoxSize.blockSize : entry.contentRect.height)
        }
      })
    : undefined

  const measureItem = (key: UseDynamicVirtualListItemKey, el: HTMLElement | null | undefined) => {
    const normalizedKey = String(key)
    const previous = elementByKey.get(normalizedKey)
    if (previous && previous !== el) {
      observedElements.delete(previous)
      resizeObserver?.unobserve(previous)
      elementByKey.delete(normalizedKey)
    }
    if (!el)
      return
    elementByKey.set(normalizedKey, el)
    observedElements.set(el, normalizedKey)
    resizeObserver?.observe(el)
    const height = el.getBoundingClientRect?.().height || el.offsetHeight
    if (height)
      setItemSize(normalizedKey, height)
  }

  tryOnScopeDispose(() => {
    resizeObserver?.disconnect()
    observedElements.clear()
    elementByKey.clear()
  })

  // --- range calculation -------------------------------------------------

  // the item currently at the top of the viewport and the distance of the
  // viewport's top edge into it, used to keep it in place across mutations
  let anchor: { key: string, delta: number } | null = null

  const findStartIndex = (scrollTop: number) => {
    const items = offsets.value
    let low = 0
    let high = keys.value.length - 1
    let result = 0
    while (low <= high) {
      const mid = (low + high) >> 1
      if (items[mid] <= scrollTop) {
        result = mid
        low = mid + 1
      }
      else {
        high = mid - 1
      }
    }
    return result
  }

  const captureAnchor = (scrollTop: number) => {
    const count = keys.value.length
    if (!count) {
      anchor = null
      return
    }
    const index = Math.min(findStartIndex(scrollTop), count - 1)
    anchor = { key: String(keys.value[index]), delta: scrollTop - offsets.value[index] }
  }

  const calculateRange = () => {
    const element = containerRef.value
    if (!element)
      return
    const scrollTop = element.scrollTop || 0
    const count = keys.value.length
    if (!count) {
      state.value = { start: 0, end: 0 }
      currentList.value = []
      return
    }
    const firstVisible = findStartIndex(scrollTop)
    const viewBottom = scrollTop + (element.clientHeight || 0)
    let lastVisible = firstVisible
    while (lastVisible < count && offsets.value[lastVisible] < viewBottom)
      lastVisible++
    const start = Math.max(0, firstVisible - overscan)
    const end = Math.min(count, lastVisible + overscan)
    state.value = { start, end }
    currentList.value = source.value
      .slice(start, end)
      .map((data, index) => {
        const itemIndex = start + index
        const key = keys.value[itemIndex]
        return {
          data,
          index: itemIndex,
          key,
          size: getSize(key),
          offsetTop: offsets.value[itemIndex],
        }
      })
  }

  const handleScroll = () => {
    const element = containerRef.value
    if (!element)
      return
    captureAnchor(element.scrollTop || 0)
    calculateRange()
  }

  // keep the anchored item at its viewport position when items are inserted
  // or removed before it
  watch(keys, () => {
    const element = containerRef.value
    if (element && anchor) {
      const index = keys.value.findIndex(key => String(key) === anchor!.key)
      if (index !== -1) {
        const scrollTop = offsets.value[index] + anchor.delta
        if (Math.abs(scrollTop - element.scrollTop) > 1)
          element.scrollTop = scrollTop
      }
    }
    calculateRange()
  }, { flush: 'post' })

  watch([containerSize.width, containerSize.height, containerRef, offsets], () => {
    calculateRange()
  })

  // --- scrolling ---------------------------------------------------------

  const scrollTo = (index: number, options: UseDynamicVirtualListScrollToOptions = defaultScrollToOptions) => {
    const element = containerRef.value
    if (!element || !keys.value.length)
      return

    const { behavior, block } = { ...defaultScrollToOptions, ...options }
    const target = Math.max(0, Math.min(index, keys.value.length - 1))
    let offset = 0
    if (block === 'center') {
      offset = (element.clientHeight - getSize(keys.value[target])) / 2
    }
    else if (block === 'end') {
      offset = element.clientHeight - getSize(keys.value[target])
    }
    else if (block === 'nearest') {
      const containerScrollPosition = element.scrollTop
      if (offsets.value[target] > containerScrollPosition + (element.clientHeight / 2))
        offset = element.clientHeight - getSize(keys.value[target])
    }

    element.scrollTo({
      top: offsets.value[target] - offset,
      behavior,
    })

    captureAnchor(element.scrollTop || 0)
    calculateRange()
  }

  const offsetTop = computed(() => offsets.value[state.value.start] ?? 0)

  const containerStyle: StyleValue = { overflowY: 'auto' }

  const wrapperProps = computed(() => {
    return {
      style: {
        width: '100%',
        height: `${totalHeight.value - offsetTop.value}px`,
        marginTop: `${offsetTop.value}px`,
      },
    }
  })

  return {
    list: currentList,
    totalHeight,
    scrollTo,
    measureItem,
    setItemSize,
    containerProps: {
      ref: containerRef,
      onScroll: () => {
        handleScroll()
      },
      style: containerStyle,
    },
    wrapperProps,
  }
}
