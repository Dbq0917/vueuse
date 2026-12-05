import { beforeEach, describe, expect, it } from 'vitest'
import { ref as deepRef, nextTick } from 'vue'
import { useDynamicVirtualList } from './index'

function createDiv(properties: Partial<HTMLElement>) {
  return {
    ...document.createElement('div'),
    ...properties,
    scrollTo(options?: ScrollToOptions | number) {
      if (typeof options === 'object') {
        if (options.top)
          this.scrollTop = options.top
        if (options.left)
          this.scrollLeft = options.left
      }
    },
  }
}

function createItems(count: number, prefix = 'item') {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}` }))
}

describe('useDynamicVirtualList', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('should be defined', () => {
    expect(useDynamicVirtualList).toBeDefined()
  })

  it('grows the total height with the data instead of a fixed row height', () => {
    const source = deepRef(createItems(4))
    const { totalHeight, setItemSize } = useDynamicVirtualList(source, {
      estimatedItemHeight: 50,
      itemKey: 'id',
    })

    expect(totalHeight.value).toBe(200)

    source.value.push({ id: 'item-4' })
    expect(totalHeight.value).toBe(250)

    setItemSize('item-0', 120)
    expect(totalHeight.value).toBe(320)
  })

  it('positions each row by its own measured height', () => {
    const {
      list,
      setItemSize,
      containerProps: { ref: containerRef },
      scrollTo,
    } = useDynamicVirtualList(deepRef(createItems(6)), {
      estimatedItemHeight: 50,
      itemKey: 'id',
      overscan: 1,
    })
    containerRef.value = createDiv({ clientHeight: 200 })

    setItemSize('item-0', 120)
    setItemSize('item-2', 10)
    scrollTo(0)

    expect(list.value.map(i => [i.data.id, i.offsetTop, i.size])).toEqual([
      ['item-0', 0, 120],
      ['item-1', 120, 50],
      ['item-2', 170, 10],
      ['item-3', 180, 50],
      ['item-4', 230, 50],
    ])
  })

  it('returns the visible window for variable heights', async () => {
    const {
      list,
      setItemSize,
      containerProps: { ref: containerRef },
      scrollTo,
    } = useDynamicVirtualList(deepRef(createItems(7)), {
      estimatedItemHeight: 50,
      itemKey: 'id',
      overscan: 1,
    })
    containerRef.value = createDiv({ clientHeight: 150 })

    scrollTo(0)
    expect(list.value.map(i => i.data.id)).toEqual(['item-0', 'item-1', 'item-2', 'item-3'])

    // a taller first row leaves less room for the rows after it
    setItemSize('item-0', 100)
    await nextTick()
    expect(list.value.map(i => i.data.id)).toEqual(['item-0', 'item-1', 'item-2'])

    scrollTo(2)
    expect(list.value.map(i => i.data.id)).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5'])
  })

  it('keeps the row being viewed in place when rows are inserted before it', async () => {
    const source = deepRef(createItems(10))
    const {
      list,
      containerProps: { ref: containerRef },
      scrollTo,
    } = useDynamicVirtualList(source, {
      estimatedItemHeight: 50,
      itemKey: 'id',
      overscan: 1,
    })
    const div = createDiv({ clientHeight: 100 })
    containerRef.value = div

    scrollTo(4)
    expect(div.scrollTop).toBe(200)
    expect(list.value[1].data.id).toBe('item-4')

    source.value.unshift({ id: 'item-new' })
    await nextTick()

    // the anchored row stays at the same viewport position instead of
    // being pushed away by the inserted row
    expect(div.scrollTop).toBe(250)
    expect(list.value[1].data.id).toBe('item-4')
  })

  it('reuses measured heights after a reload through persisted storage', () => {
    const options = {
      estimatedItemHeight: 50,
      itemKey: 'id' as const,
      persistKey: 'ticket-list',
    }
    const first = useDynamicVirtualList(deepRef(createItems(4)), options)
    first.setItemSize('item-0', 120)
    first.setItemSize('item-1', 80)

    expect(window.localStorage.getItem('ticket-list:item-0')).toBe('120')

    // a new instance (e.g. after a page refresh) sees the recorded heights
    // before anything is measured again
    const second = useDynamicVirtualList(deepRef(createItems(4)), options)
    expect(second.totalHeight.value).toBe(120 + 80 + 50 + 50)
  })

  it('synchronizes measured heights across tabs through storage events', () => {
    const options = {
      estimatedItemHeight: 50,
      itemKey: 'id' as const,
      persistKey: 'ticket-list',
    }
    const first = useDynamicVirtualList(deepRef(createItems(3)), options)
    const second = useDynamicVirtualList(deepRef(createItems(3)), options)

    first.setItemSize('item-0', 90)
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'ticket-list:item-0',
      newValue: '90',
      storageArea: window.localStorage,
    }))

    expect(second.totalHeight.value).toBe(90 + 50 + 50)

    // a corrupted entry from another tab is ignored on its own
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'ticket-list:item-1',
      newValue: '{"height":',
      storageArea: window.localStorage,
    }))
    expect(second.totalHeight.value).toBe(90 + 50 + 50)
  })

  it('only discards the corrupted entry when persisted data is half-written', () => {
    window.localStorage.setItem('ticket-list:item-0', '120')
    window.localStorage.setItem('ticket-list:item-1', '{"height":')
    window.localStorage.setItem('ticket-list:item-2', '-30')
    window.localStorage.setItem('ticket-list:item-3', '80')

    const { totalHeight } = useDynamicVirtualList(deepRef(createItems(4)), {
      estimatedItemHeight: 50,
      itemKey: 'id',
      persistKey: 'ticket-list',
    })

    // valid entries are kept, corrupted ones fall back to the estimate
    expect(totalHeight.value).toBe(120 + 50 + 50 + 80)
  })

  it('measures rows through measureItem', () => {
    const {
      list,
      measureItem,
      containerProps: { ref: containerRef },
      scrollTo,
    } = useDynamicVirtualList(deepRef(createItems(4)), {
      estimatedItemHeight: 50,
      itemKey: 'id',
      overscan: 1,
    })
    containerRef.value = createDiv({ clientHeight: 100 })

    measureItem('item-0', { getBoundingClientRect: () => ({ height: 130 }) } as unknown as HTMLElement)
    measureItem('item-0', null)
    scrollTo(0)

    expect(list.value[0].size).toBe(130)
    expect(list.value[1].offsetTop).toBe(130)
  })

  it('aligns scrollTo inside the container with the block option', () => {
    const {
      list,
      containerProps: { ref: containerRef },
      scrollTo,
    } = useDynamicVirtualList(deepRef(createItems(7)), {
      estimatedItemHeight: 50,
      itemKey: 'id',
      overscan: 1,
    })
    const div = createDiv({ clientHeight: 140 })
    containerRef.value = div

    scrollTo(3, { block: 'start' })
    expect(div.scrollTop).toBe(150)
    expect(list.value.map(i => i.data.id)).toEqual(['item-2', 'item-3', 'item-4', 'item-5', 'item-6'])

    scrollTo(3, { block: 'end' })
    expect(div.scrollTop).toBe(60)
    expect(list.value.map(i => i.data.id)).toEqual(['item-0', 'item-1', 'item-2', 'item-3', 'item-4'])
  })
})
