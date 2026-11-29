export const SPLIT_PANE_RESIZE_END_EVENT = 'split-pane:resize-end'

/** 当前是否处于 SplitPane 拖拽调整尺寸期间 */
export function isSplitPaneResizing(): boolean {
  return typeof document !== 'undefined' && document.body.classList.contains('split-pane-resizing')
}

/** 通知所有挂起的 ResizeObserver 在拖拽结束后立即同步最新尺寸 */
export function notifySplitPaneResizeEnd(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SPLIT_PANE_RESIZE_END_EVENT))
  }
}

/**
 * 监听元素尺寸变化；当 SplitPane 正在拖拽时自动挂起回调，
 * 避免触发虚拟列表 / 布局树的级联重排风暴，松手瞬间立即补测一次。
 */
export function observeElementResize(
  el: HTMLElement,
  onResize: (entry?: ResizeObserverEntry) => void
): () => void {
  let pending = false

  const handleResizeEnd = () => {
    if (!pending) return
    pending = false
    onResize()
  }

  window.addEventListener(SPLIT_PANE_RESIZE_END_EVENT, handleResizeEnd)

  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(entries => {
      const entry = entries[0]
      if (!entry) return
      if (isSplitPaneResizing()) {
        pending = true
        return
      }
      pending = false
      onResize(entry)
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      window.removeEventListener(SPLIT_PANE_RESIZE_END_EVENT, handleResizeEnd)
    }
  }

  const handleWindowResize = () => {
    if (isSplitPaneResizing()) {
      pending = true
      return
    }
    pending = false
    onResize()
  }
  window.addEventListener('resize', handleWindowResize)
  return () => {
    window.removeEventListener('resize', handleWindowResize)
    window.removeEventListener(SPLIT_PANE_RESIZE_END_EVENT, handleResizeEnd)
  }
}
