<template>
  <!-- 状态播报区必须常驻挂载：读屏器只播报已存在的 live 区域里的文本变化，所以页面不能把它放进任何 v-if -->
  <div role="status" aria-live="polite" data-testid="meta-live" :style="VISUALLY_HIDDEN">{{ message }}</div>
</template>

<script setup lang="ts">
  defineOptions({ name: 'MetaLiveRegion' });

  defineProps<{ message: string }>();

  /** 视觉隐藏但对读屏器可见；仓库内没有现成的同类样式约定，这里用最小内联样式 */
  const VISUALLY_HIDDEN = {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    padding: '0',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    border: '0',
  } as const;
</script>
