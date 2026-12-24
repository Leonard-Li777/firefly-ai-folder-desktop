import { useCallback, useEffect, useRef } from 'react'

export interface UseDragAutoScrollOptions {
  /** 触发自动滚屏的上下边缘热区宽度（px），默认 48 */
  edgeThresholdPx?: number
  /** 每帧最大滚动步长（px），默认 16 */
  maxSpeedPxPerFrame?: number
}

/**
 * 虚拟化树与未归类列表复用的拖拽边缘自动滚屏 Hook：
 * - 指针进入容器上下 48px 热区时启动 rAF 自动滚屏；
 * - 绑定 window 级 dragend / drop / blur 终态清理，确保指针拖出窗口松手立即停止滚屏。
 */
export function useDragAutoScroll(
  containerRef: React.RefObject<HTMLElement | null>,
  options?: UseDragAutoScrollOptions
) {
  const edgeThresholdPx = options?.edgeThresholdPx ?? 48
  const maxSpeedPxPerFrame = options?.maxSpeedPxPerFrame ?? 16

  const velocityRef = useRef(0)
  const rafIdRef = useRef<number | null>(null)
  const windowListenersBoundRef = useRef(false)

  const stopAutoScroll = useCallback(() => {
    velocityRef.current = 0
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    if (windowListenersBoundRef.current && typeof window !== 'undefined') {
      window.removeEventListener('dragend', stopAutoScroll)
      window.removeEventListener('drop', stopAutoScroll)
      window.removeEventListener('blur', stopAutoScroll)
      windowListenersBoundRef.current = false
    }
  }, [])

  const tick = useCallback(() => {
    const container = containerRef.current
    const velocity = velocityRef.current
    if (!container || velocity === 0) {
      rafIdRef.current = null
      return
    }
    container.scrollTop += velocity
    rafIdRef.current = requestAnimationFrame(tick)
  }, [containerRef])

  const handleDragOver = useCallback(
    (e: React.DragEvent | DragEvent) => {
      const container = containerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.height <= 0) return

      const distTop = e.clientY - rect.top
      const distBottom = rect.bottom - e.clientY

      let nextVelocity = 0
      if (distTop >= 0 && distTop < edgeThresholdPx) {
        const ratio = Math.max(0.15, (edgeThresholdPx - distTop) / edgeThresholdPx)
        nextVelocity = -Math.ceil(ratio * maxSpeedPxPerFrame)
      } else if (distBottom >= 0 && distBottom < edgeThresholdPx) {
        const ratio = Math.max(0.15, (edgeThresholdPx - distBottom) / edgeThresholdPx)
        nextVelocity = Math.ceil(ratio * maxSpeedPxPerFrame)
      }

      if (nextVelocity === 0) {
        if (velocityRef.current !== 0) {
          stopAutoScroll()
        }
        return
      }

      velocityRef.current = nextVelocity
      if (!windowListenersBoundRef.current && typeof window !== 'undefined') {
        window.addEventListener('dragend', stopAutoScroll)
        window.addEventListener('drop', stopAutoScroll)
        window.addEventListener('blur', stopAutoScroll)
        windowListenersBoundRef.current = true
      }
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(tick)
      }
    },
    [containerRef, edgeThresholdPx, maxSpeedPxPerFrame, stopAutoScroll, tick]
  )

  useEffect(() => {
    return () => {
      stopAutoScroll()
    }
  }, [stopAutoScroll])

  return { handleDragOver, stopAutoScroll }
}
