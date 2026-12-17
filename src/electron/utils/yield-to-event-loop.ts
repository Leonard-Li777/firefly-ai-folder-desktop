/**
 * 公共事件循环让路工具（Spec §2.3 / §3.2(5)）
 *
 * 底层强制使用 `setImmediate`（宏任务让路，真正交还事件循环给 I/O、定时器与 IPC），
 * 严禁使用 `Promise.resolve()` 或 `process.nextTick()` 微任务伪让路。
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>(resolve => {
    setImmediate(resolve)
  })
}
