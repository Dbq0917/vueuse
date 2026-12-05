---
category: Component
---

# useDynamicVirtualList

::: warning
Consider using [`@tanstack/vue-virtual`](https://tanstack.com/virtual/v3/docs/framework/vue/vue-virtual) instead, if you are looking for more features.
:::

Create virtual lists for items with **dynamic, unknown heights**. Unlike [`useVirtualList`](/core/useVirtualList), you don't need to know the height of each row upfront: the total height grows with the measured height of every item, and each row is positioned by its own actual height. Rows are measured automatically with a `ResizeObserver` once rendered.

## Usage

```vue
<script setup lang="ts">
import { useDynamicVirtualList } from '@vueuse/core'
import { shallowRef } from 'vue'

const tickets = shallowRef([/* ... */])

const { list, containerProps, wrapperProps, measureItem } = useDynamicVirtualList(tickets, {
  // used for rows that have not been measured yet
  estimatedItemHeight: 60,
  // stable identity of each row, required for scroll anchoring
  // and height persistence
  itemKey: 'id',
})
</script>

<template>
  <div v-bind="containerProps" style="height: 300px">
    <div v-bind="wrapperProps">
      <div
        v-for="item in list"
        :key="item.key"
        :ref="el => measureItem(item.key, el)"
      >
        <!-- rows may have any height: attachments, long notes, ... -->
        {{ item.data.title }}
      </div>
    </div>
  </div>
</template>
```

### Scroll anchoring

When rows are inserted before the row currently being viewed (e.g. new items arriving at the top of the list), the scroll position is adjusted so that the viewed row stays in place instead of being pushed away. This requires a stable `itemKey`; with the default index-based key the positions cannot be tracked across insertions.

### Persisting measured heights

Set `persistKey` to store every measured height in `localStorage` under `${persistKey}:${itemKey}`. Heights are then available immediately after a page reload (no jump back to the estimated height) and are synchronized across tabs through `storage` events.

Each row is stored as its own entry and validated independently when read, so a corrupted or half-written entry only invalidates itself and falls back to `estimatedItemHeight` for that single row.

```ts
const { list, containerProps, wrapperProps, measureItem } = useDynamicVirtualList(tickets, {
  estimatedItemHeight: 60,
  itemKey: 'id',
  persistKey: 'ticket-list',
})
```

## Config

| State               | Type                                           | Description                                                              |
| ------------------- | ---------------------------------------------- | ------------------------------------------------------------------------ |
| estimatedItemHeight | `number`                                       | height used for rows that have not been measured yet (default: `50`)     |
| itemKey             | `keyof T \| (item, index) => string \| number` | stable identity of a row (default: the row index)                        |
| persistKey          | `string`                                       | persists measured heights to `localStorage` and syncs them across tabs   |
| overscan            | `number`                                       | number of pre-rendered DOM nodes outside of the view area (default: `5`) |
