import React, { useRef, useCallback, useLayoutEffect, useState } from 'react'
import { useAnalysisQueueStore } from '../../stores/analysis-queue-store'
import { AnalysisQueueContent } from './AnalysisQueueContent'
import {
  FOOTER_QUEUE_ANCHOR_SELECTOR,
  dispatchQueueAnchorPulse
} from '../common/FooterQueueStatusButton'
import { t } from '@app/languages'

type PanelFlightPhase = 'closed' | 'opening' | 'open' | 'closing'

interface PanelRectSnapshot {
  top: number
  left: number
  width: number
  height: number
}

const OPEN_DURATION_MS = 420
const CLOSE_DURATION_MS = 380
const CLOSE_LANDING_PULSE_MS = 300

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function computeFlightTransform(panelRect: PanelRectSnapshot): string {
  const anchorEl =
    typeof document !== 'undefined' ? document.querySelector(FOOTER_QUEUE_ANCHOR_SELECTOR) : null
  const anchorRect = anchorEl?.getBoundingClientRect()

  if (!anchorRect || (anchorRect.width === 0 && anchorRect.height === 0)) {
    return 'translate3d(0px, 48px, 0) scale(0.92, 0.88)'
  }

  const panelCenterX = panelRect.left + panelRect.width / 2
  const panelCenterY = panelRect.top + panelRect.height / 2
  const anchorCenterX = anchorRect.left + anchorRect.width / 2
  const anchorCenterY = anchorRect.top + anchorRect.height / 2

  const dx = anchorCenterX - panelCenterX
  const dy = anchorCenterY - panelCenterY
  const scaleX = Math.max(0.08, Math.min(0.38, anchorRect.width / Math.max(panelRect.width, 1)))
  const scaleY = Math.max(0.06, Math.min(0.28, anchorRect.height / Math.max(panelRect.height, 1)))

  return `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)})`
}

function clearFlightInlineStyles(el: HTMLDivElement | null): void {
  if (!el) return
  el.style.transition = ''
  el.style.transform = ''
  el.style.transformOrigin = ''
  el.style.opacity = ''
  el.style.borderRadius = ''
  el.style.willChange = ''
}

export function QueueSplitPanel() {
  // R-20：整店订阅改稳定细粒度 selector，队列进度推送不再触发本面板重渲染
  const viewMode = useAnalysisQueueStore(s => s.viewMode)
  const isSplitOpen = useAnalysisQueueStore(s => s.isSplitOpen)
  const splitHeight = useAnalysisQueueStore(s => s.splitHeight)
  const setSplitHeight = useAnalysisQueueStore(s => s.setSplitHeight)
  const isSplitMinimized = useAnalysisQueueStore(s => s.isSplitMinimized)

  const shouldShow = viewMode === 'split' && isSplitOpen
  const [phase, setPhase] = useState<PanelFlightPhase>(() => (shouldShow ? 'open' : 'closed'))
  const [closingRect, setClosingRect] = useState<PanelRectSnapshot | null>(null)
  const [isDragging, setIsDragging] = useState(false)

  const splitHeightRef = useRef(splitHeight)
  splitHeightRef.current = splitHeight
  const panelRef = useRef<HTMLDivElement | null>(null)
  const isDraggingRef = useRef(false)
  const startYRef = useRef(0)
  const startHeightRef = useRef(0)

  // 状态迁移：打开时从 Footer 锚点飞出，关闭时收缩飞入 Footer 锚点（独立窗口切换则直接卸载）
  useLayoutEffect(() => {
    if (viewMode !== 'split') {
      clearFlightInlineStyles(panelRef.current)
      setClosingRect(null)
      setPhase('closed')
      return
    }

    if (shouldShow) {
      if (phase === 'closed' || phase === 'closing') {
        setClosingRect(null)
        if (prefersReducedMotion()) {
          clearFlightInlineStyles(panelRef.current)
          setPhase('open')
        } else {
          dispatchQueueAnchorPulse('open')
          setPhase('opening')
        }
      }
      return
    }

    // shouldShow === false（且仍在 split 模式）：触发飞入 Footer 锚点动画
    if (phase === 'open' || phase === 'opening') {
      if (prefersReducedMotion()) {
        clearFlightInlineStyles(panelRef.current)
        setClosingRect(null)
        setPhase('closed')
        return
      }
      const rect = panelRef.current?.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0) {
        setClosingRect({
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height
        })
      } else {
        setClosingRect(null)
      }
      setPhase('closing')
    }
  }, [viewMode, shouldShow, phase])

  // 播放飞出 / 飞入关键帧（Web Animations API 直送合成线程，杜绝 Chromium 同帧样式合并导致无动画）
  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return

    let animation: Animation | null = null
    let finishTimer: ReturnType<typeof setTimeout> | null = null
    let pulseTimer: ReturnType<typeof setTimeout> | null = null
    let finished = false

    const finishOpen = () => {
      if (finished) return
      finished = true
      animation?.cancel()
      clearFlightInlineStyles(panelRef.current)
      setPhase('open')
    }

    const finishClose = () => {
      if (finished) return
      finished = true
      animation?.cancel()
      clearFlightInlineStyles(panelRef.current)
      setClosingRect(null)
      setPhase('closed')
    }

    if (phase === 'opening') {
      const rect = el.getBoundingClientRect()
      const startTransform = computeFlightTransform({
        top: rect.top,
        left: rect.left,
        width: rect.width || window.innerWidth,
        height: rect.height || splitHeightRef.current
      })

      el.style.transformOrigin = 'center center'
      el.style.willChange = 'transform, opacity'

      if (typeof el.animate === 'function') {
        animation = el.animate(
          [
            {
              transform: startTransform,
              opacity: 0.35,
              borderRadius: '14px',
              boxShadow: '0 0 0 2px rgba(59, 130, 246, 0.5), 0 16px 40px rgba(0, 0, 0, 0.25)'
            },
            {
              transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
              opacity: 1,
              borderRadius: '0px',
              boxShadow: '0 10px 15px -3px rgba(0, 0, 0, 0.1)'
            }
          ],
          {
            duration: OPEN_DURATION_MS,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards'
          }
        )
        animation.onfinish = finishOpen
      }

      // 兜底定时器（jsdom 或合成器异常时保证必然落定为 open）
      finishTimer = setTimeout(finishOpen, OPEN_DURATION_MS + 40)
    } else if (phase === 'closing') {
      const rect = closingRect ?? el.getBoundingClientRect()
      const endTransform = computeFlightTransform({
        top: rect.top,
        left: rect.left,
        width: rect.width || window.innerWidth,
        height: rect.height || splitHeightRef.current
      })

      el.style.transformOrigin = 'center center'
      el.style.willChange = 'transform, opacity'

      if (typeof el.animate === 'function') {
        animation = el.animate(
          [
            {
              transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
              opacity: 1,
              borderRadius: '0px',
              boxShadow: '0 10px 25px rgba(0, 0, 0, 0.18)'
            },
            {
              transform: endTransform,
              opacity: 0.22,
              borderRadius: '14px',
              boxShadow: '0 0 0 2px rgba(59, 130, 246, 0.55), 0 8px 24px rgba(59, 130, 246, 0.25)'
            }
          ],
          {
            duration: CLOSE_DURATION_MS,
            easing: 'cubic-bezier(0.32, 0, 0.2, 1)',
            fill: 'forwards'
          }
        )
        animation.onfinish = finishClose
      }

      pulseTimer = setTimeout(() => {
        dispatchQueueAnchorPulse('close')
      }, CLOSE_LANDING_PULSE_MS)

      // 兜底定时器（jsdom 或合成器异常时保证必然卸载）
      finishTimer = setTimeout(finishClose, CLOSE_DURATION_MS + 40)
    }

    return () => {
      finished = true
      animation?.cancel()
      if (pulseTimer) clearTimeout(pulseTimer)
      if (finishTimer) clearTimeout(finishTimer)
    }
  }, [phase, closingRect])

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      isDraggingRef.current = true
      setIsDragging(true)
      startYRef.current = e.clientY
      startHeightRef.current = splitHeight

      const handleMouseMove = (moveEvent: MouseEvent) => {
        if (!isDraggingRef.current) return
        const deltaY = startYRef.current - moveEvent.clientY
        const newHeight = startHeightRef.current + deltaY
        setSplitHeight(newHeight)
      }

      const handleMouseUp = () => {
        isDraggingRef.current = false
        setIsDragging(false)
        window.removeEventListener('mousemove', handleMouseMove)
        window.removeEventListener('mouseup', handleMouseUp)
      }

      window.addEventListener('mousemove', handleMouseMove)
      window.addEventListener('mouseup', handleMouseUp)
    },
    [splitHeight, setSplitHeight]
  )

  if (phase === 'closed') {
    return null
  }

  const isClosingFixed = phase === 'closing' && closingRect !== null
  const containerStyle: React.CSSProperties = isClosingFixed
    ? {
        position: 'fixed',
        top: `${closingRect.top}px`,
        left: `${closingRect.left}px`,
        width: `${closingRect.width}px`,
        height: `${closingRect.height}px`,
        zIndex: 9999,
        pointerEvents: 'none'
      }
    : isSplitMinimized
      ? phase === 'opening'
        ? { zIndex: 9999 }
        : {}
      : phase === 'opening'
        ? { height: `${splitHeight}px`, zIndex: 9999 }
        : { height: `${splitHeight}px` }

  return (
    <div
      ref={panelRef}
      data-testid="queue-split-panel"
      data-flight-phase={phase}
      className={`w-full flex flex-col border-t border-border bg-background relative shadow-lg overflow-hidden ${
        isClosingFixed ? 'border border-border/80 shadow-2xl' : 'z-20'
      } ${isDragging || phase === 'opening' || phase === 'closing' ? 'transition-none' : 'transition-[height] duration-200'}`}
      style={containerStyle}
    >
      {/* 拖拽分割线 Handle Bar - 最小化状态下隐藏或禁用拖拽 */}
      {!isSplitMinimized && (
        <div
          className="w-full h-2 cursor-row-resize bg-muted/60 hover:bg-primary/40 active:bg-primary transition-colors flex items-center justify-center shrink-0 select-none group"
          onMouseDown={handleMouseDown}
          title={t('拖拽改变分栏高度')}
        >
          <div className="w-12 h-1 rounded-full bg-border group-hover:bg-primary-foreground/60 transition-colors" />
        </div>
      )}

      {/* 分栏主体内容区 */}
      <div className="flex-1 min-h-0 overflow-hidden">
        <AnalysisQueueContent mode="split" />
      </div>
    </div>
  )
}
