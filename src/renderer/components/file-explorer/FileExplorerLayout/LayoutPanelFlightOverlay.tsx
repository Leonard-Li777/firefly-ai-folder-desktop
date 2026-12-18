import React, { useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Eye, SlidersHorizontal } from 'lucide-react'
import { t } from '@app/languages'
import {
  LAYOUT_SWITCHER_ANCHOR_SELECTOR,
  dispatchLayoutAnchorPulse
} from '../layout-switcher/LayoutSwitcherButtons'

export type LayoutFlightPanelId = 'preview' | 'details'

export interface LayoutFlightRect {
  top: number
  left: number
  width: number
  height: number
}

export interface LayoutPanelFlightItem {
  id: number
  panelId: LayoutFlightPanelId
  direction: 'open' | 'close'
  rect: LayoutFlightRect
}

export const LAYOUT_OPEN_DURATION_MS = 400
export const LAYOUT_CLOSE_DURATION_MS = 380
export const LAYOUT_CLOSE_LANDING_PULSE_MS = 290

/**
 * 计算布局区域相对顶部「布局按钮组」锚点的飞入/飞出 transform 向量
 */
export function computeLayoutFlightTransform(panelRect: LayoutFlightRect): string {
  const anchorEl =
    typeof document !== 'undefined' ? document.querySelector(LAYOUT_SWITCHER_ANCHOR_SELECTOR) : null
  const anchorRect = anchorEl?.getBoundingClientRect()

  if (!anchorRect || (anchorRect.width === 0 && anchorRect.height === 0)) {
    return 'translate3d(0px, -48px, 0) scale(0.88, 0.88)'
  }

  const panelCenterX = panelRect.left + panelRect.width / 2
  const panelCenterY = panelRect.top + panelRect.height / 2
  const anchorCenterX = anchorRect.left + anchorRect.width / 2
  const anchorCenterY = anchorRect.top + anchorRect.height / 2

  const dx = anchorCenterX - panelCenterX
  const dy = anchorCenterY - panelCenterY
  const scaleX = Math.max(0.08, Math.min(0.35, anchorRect.width / Math.max(panelRect.width, 1)))
  const scaleY = Math.max(0.06, Math.min(0.25, anchorRect.height / Math.max(panelRect.height, 1)))

  return `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0) scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)})`
}

interface FlightGhostProps {
  item: LayoutPanelFlightItem
  onComplete: (id: number) => void
}

const FlightGhost: React.FC<FlightGhostProps> = ({ item, onComplete }) => {
  const ghostRef = useRef<HTMLDivElement | null>(null)
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  useLayoutEffect(() => {
    const el = ghostRef.current
    if (!el) return

    let animation: Animation | null = null
    let finishTimer: ReturnType<typeof setTimeout> | null = null
    let pulseTimer: ReturnType<typeof setTimeout> | null = null
    let finished = false

    const finish = () => {
      if (finished) return
      finished = true
      animation?.cancel()
      onCompleteRef.current(item.id)
    }

    const anchorTransform = computeLayoutFlightTransform(item.rect)
    const duration = item.direction === 'open' ? LAYOUT_OPEN_DURATION_MS : LAYOUT_CLOSE_DURATION_MS

    if (typeof el.animate === 'function') {
      if (item.direction === 'open') {
        animation = el.animate(
          [
            {
              transform: anchorTransform,
              opacity: 0.92,
              borderRadius: '999px',
              boxShadow: '0 0 0 2px rgba(59, 130, 246, 0.55), 0 12px 32px rgba(59, 130, 246, 0.28)'
            },
            {
              offset: 0.72,
              transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
              opacity: 0.72,
              borderRadius: '6px',
              boxShadow: '0 0 0 1px rgba(59, 130, 246, 0.3), 0 8px 24px rgba(0, 0, 0, 0.14)'
            },
            {
              transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
              opacity: 0,
              borderRadius: '0px',
              boxShadow: '0 0 0 0px rgba(59, 130, 246, 0)'
            }
          ],
          {
            duration,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'forwards'
          }
        )
      } else {
        animation = el.animate(
          [
            {
              transform: 'translate3d(0px, 0px, 0) scale(1, 1)',
              opacity: 0.92,
              borderRadius: '0px',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.16)'
            },
            {
              transform: anchorTransform,
              opacity: 0.25,
              borderRadius: '999px',
              boxShadow: '0 0 0 2px rgba(59, 130, 246, 0.6), 0 8px 24px rgba(59, 130, 246, 0.3)'
            }
          ],
          {
            duration,
            easing: 'cubic-bezier(0.32, 0, 0.2, 1)',
            fill: 'forwards'
          }
        )
      }
      animation.onfinish = finish
    }

    if (item.direction === 'close') {
      pulseTimer = setTimeout(() => {
        dispatchLayoutAnchorPulse('close')
      }, LAYOUT_CLOSE_LANDING_PULSE_MS)
    }

    finishTimer = setTimeout(finish, duration + 50)

    return () => {
      finished = true
      animation?.cancel()
      if (pulseTimer) clearTimeout(pulseTimer)
      if (finishTimer) clearTimeout(finishTimer)
    }
  }, [item])

  const label = item.panelId === 'preview' ? t('文件预览') : t('文件属性')

  return (
    <div
      ref={ghostRef}
      data-testid={`layout-flight-ghost-${item.panelId}`}
      data-flight-direction={item.direction}
      aria-hidden="true"
      className="fixed z-[65] pointer-events-none flex items-center justify-center bg-card/90 backdrop-blur-md border border-primary/45 overflow-hidden"
      style={{
        top: `${item.rect.top}px`,
        left: `${item.rect.left}px`,
        width: `${item.rect.width}px`,
        height: `${item.rect.height}px`,
        transformOrigin: 'center center',
        willChange: 'transform, opacity'
      }}
    >
      <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary/10 border border-primary/25 text-primary text-xs font-medium shadow-xs">
        {item.panelId === 'preview' ? (
          <Eye className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
        )}
        <span>{label}</span>
      </div>
    </div>
  )
}

export interface LayoutPanelFlightOverlayProps {
  flights: LayoutPanelFlightItem[]
  onFlightComplete: (id: number) => void
}

/**
 * 布局区域开关飞入/飞出动画浮层（Portal 至 document.body，突破 SplitPane overflow-hidden 裁切）
 */
export const LayoutPanelFlightOverlay: React.FC<LayoutPanelFlightOverlayProps> = ({
  flights,
  onFlightComplete
}) => {
  if (flights.length === 0 || typeof document === 'undefined') {
    return null
  }

  return createPortal(
    <>
      {flights.map(item => (
        <FlightGhost key={item.id} item={item} onComplete={onFlightComplete} />
      ))}
    </>,
    document.body
  )
}
