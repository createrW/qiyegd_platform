import { getCurrentInstance, getCurrentScope, onBeforeUnmount, onScopeDispose } from 'vue';

export interface LatestListRequestOptions<TParams, TResult> {
  fetcher: (params: TParams, options: { signal: AbortSignal }) => Promise<TResult>;
  onSuccess?: (result: TResult, params: TParams) => void;
}

/**
 * 列表查询的并发与卸载守卫：
 * - 每次发起新请求时递增 requestSeq，并通过 AbortController 中止上一个未完成列表请求；
 * - 若旧请求先发后到（无论 resolve 或 reject），均忽略其响应并交由最新请求的结果生效，阻止陈旧响应更新筛选状态或污染列表数据；
 * - 组件卸载时中止在途请求并停止后续状态更新。
 */
export function useLatestListRequest<TParams, TResult>(
  options: LatestListRequestOptions<TParams, TResult>,
) {
  let requestSeq = 0;
  let disposed = false;
  let controller: AbortController | null = null;
  let activeEntry: { seq: number; promise: Promise<TResult> } | null = null;

  function dispose(): void {
    disposed = true;
    controller?.abort();
    controller = null;
  }

  if (getCurrentInstance()) {
    onBeforeUnmount(dispose);
  } else if (getCurrentScope()) {
    onScopeDispose(dispose);
  }

  function load(params: TParams): Promise<TResult> {
    if (disposed) {
      return Promise.resolve(undefined as unknown as TResult);
    }

    const seq = ++requestSeq;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;

    const currentPromise: Promise<TResult> = (async () => {
      try {
        const result = await options.fetcher(params, { signal: currentController.signal });
        if (disposed) return undefined as unknown as TResult;
        if (seq !== requestSeq || currentController.signal.aborted) {
          if (activeEntry && activeEntry.seq !== seq) {
            return await activeEntry.promise;
          }
          return undefined as unknown as TResult;
        }
        options.onSuccess?.(result, params);
        return result;
      } catch (error) {
        if (disposed) return undefined as unknown as TResult;
        if (seq !== requestSeq || currentController.signal.aborted) {
          if (activeEntry && activeEntry.seq !== seq) {
            return await activeEntry.promise;
          }
          return undefined as unknown as TResult;
        }
        throw error;
      } finally {
        if (controller === currentController) {
          controller = null;
        }
      }
    })();

    activeEntry = { seq, promise: currentPromise };
    return currentPromise;
  }

  return { load, dispose };
}
