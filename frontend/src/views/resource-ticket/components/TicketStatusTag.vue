<template>
  <a-tag :color="meta.color" class="!mr-0">{{ meta.label }}</a-tag>
</template>

<script setup lang="ts">
  import { computed } from 'vue';
  import { ticketStatusMeta } from './constants';

  defineOptions({ name: 'TicketStatusTag' });

  const props = defineProps<{ status: string }>();

  const meta = computed(() => ticketStatusMeta(props.status));
</script>
