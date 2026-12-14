<template>
  <a-empty v-if="!items.length" description="No audit events yet" />
  <a-timeline v-else class="pt-2">
    <a-timeline-item v-for="event in items" :key="event.id" :color="eventColor(event.eventType)">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium">{{ eventLabel(event.eventType) }}</span>
        <a-tag :color="actorMeta(event).color" class="!mr-0">{{ actorMeta(event).label }}</a-tag>
        <span v-if="event.actorName" class="text-xs text-gray-500 break-all">{{ event.actorName }}</span>
        <span class="text-xs text-gray-400">{{ formatToDateTime(event.createdAt) }}</span>
      </div>
      <div
        v-if="describeEvent(event)"
        class="mt-1 text-sm break-all"
        :class="isFailureEvent(event.eventType) ? 'text-red-500' : 'text-gray-600'"
      >
        {{ describeEvent(event) }}
      </div>
    </a-timeline-item>
  </a-timeline>
</template>

<script setup lang="ts">
  import { computed } from 'vue';
  import {
    ACTOR_TYPE_META,
    describeEvent,
    eventColor,
    eventLabel,
    isFailureEvent,
    sortEvents,
  } from './constants';
  import type { EventView } from '@/api/resource-ticket';
  import { formatToDateTime } from '@/utils/dateUtil';

  defineOptions({ name: 'TicketTimeline' });

  const props = defineProps<{ events: EventView[] }>();

  const items = computed(() => sortEvents(props.events ?? []));

  const actorMeta = (event: EventView) =>
    ACTOR_TYPE_META[event.actorType] ?? { label: event.actorType, color: 'default' };
</script>
