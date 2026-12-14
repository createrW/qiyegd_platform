import { getCurrentInstance, getCurrentScope, nextTick, onBeforeUnmount, onScopeDispose, ref, type Ref } from 'vue';

/** 返回当前可用的元素；不存在时返回空值 */
export type ElementResolver = () => HTMLElement | null | undefined;

export interface MetaRecoveryOptions {
  /** useTicketMeta 的 loadMeta：加载成功为 true */
  loadMeta: () => Promise<boolean>;
  /** 重试入口：仍失败时焦点回到这里 */
  retryEntry: ElementResolver;
  /** 成功后的移焦目标，按顺序取第一个能获得焦点的元素（目标 → 回退）；都不可用时不移焦，也不抛错 */
  successTargets: ElementResolver[];
}

export const META_RECOVERY_MESSAGES = {
  loading: 'Reloading page metadata',
  success: 'Page metadata loaded',
  failure: 'Failed to reload page metadata',
} as const;

/** 在页面根节点内按选择器查找元素；根节点尚未挂载时返回空值 */
export function within(root: Ref<HTMLElement | null>, selector: string): ElementResolver {
  return () => root.value?.querySelector<HTMLElement>(selector);
}

/** 依次尝试让元素获得焦点；被禁用等无法聚焦的元素会被跳过 */
function focusFirst(resolvers: ElementResolver[]): void {
  for (const resolve of resolvers) {
    const element = resolve();
    if (!element) continue;
    element.focus();
    if (document.activeElement === element) return;
  }
}

/**
 * 用户点击“重试 / 重新加载”之后的恢复交互（计划 002 KTD5）：请求期间保留入口，结束后按结果移焦并更新播报文案。
 * 这里只负责时序与焦点，元数据状态仍归 useTicketMeta。首次自动加载不经过这里，所以不会抢占焦点，也不写播报。
 */
export function useMetaRecovery(options: MetaRecoveryOptions) {
  /** 用户触发的重试进行中：页面据此在请求期间保留重试入口，避免入口卸载导致焦点丢失 */
  const retrying = ref(false);
  /** aria-live 播报区的文案 */
  const announcement = ref('');
  let disposed = false;

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      disposed = true;
    });
  } else if (getCurrentScope()) {
    onScopeDispose(() => {
      disposed = true;
    });
  }

  async function retry(): Promise<void> {
    if (disposed || retrying.value) return;
    retrying.value = true;
    announcement.value = META_RECOVERY_MESSAGES.loading;
    let succeeded = false;
    try {
      succeeded = await options.loadMeta();
    } finally {
      if (!disposed) retrying.value = false;
    }
    if (disposed) return;
    announcement.value = succeeded ? META_RECOVERY_MESSAGES.success : META_RECOVERY_MESSAGES.failure;
    // 等入口卸载、内容区渲染完成后再移焦
    await nextTick();
    if (disposed) return;
    focusFirst(succeeded ? options.successTargets : [options.retryEntry]);
  }

  return { retrying, announcement, retry };
}
