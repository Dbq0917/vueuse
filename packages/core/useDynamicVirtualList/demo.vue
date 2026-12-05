<script setup lang="ts">
import { useDynamicVirtualList } from '@vueuse/core'
import { shallowRef } from 'vue'

interface Ticket {
  id: string
  title: string
  note?: string
  attachments?: number
}

let nextId = 0
function createTicket(): Ticket {
  const id = nextId++
  return {
    id: `ticket-${id}`,
    title: `Ticket #${id}`,
    note: id % 3 === 0 ? 'A ticket with a much longer note that makes its row taller than the others.' : undefined,
    attachments: id % 4 === 0 ? (id % 8) + 1 : undefined,
  }
}

const tickets = shallowRef<Ticket[]>(Array.from({ length: 1000 }, () => createTicket()))

const { list, containerProps, wrapperProps, measureItem } = useDynamicVirtualList(tickets, {
  estimatedItemHeight: 46,
  itemKey: 'id',
  persistKey: 'vueuse-dynamic-virtual-list-demo',
  overscan: 10,
})

function prepend() {
  tickets.value = [createTicket(), ...tickets.value]
}
</script>

<template>
  <div>
    <button @click="prepend">
      Prepend a ticket
    </button>
    <div v-bind="containerProps" class="h-300px overflow-auto p-2 bg-gray-500/5 rounded mt-2">
      <div v-bind="wrapperProps">
        <div
          v-for="item in list"
          :key="item.key"
          :ref="el => measureItem(item.key, el as HTMLElement | null)"
          class="border border-$c-divider mb-2 p-2"
        >
          <div>{{ item.data.title }}</div>
          <div v-if="item.data.note" opacity="70">
            {{ item.data.note }}
          </div>
          <div v-if="item.data.attachments" opacity="70">
            {{ item.data.attachments }} attachment(s)
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
