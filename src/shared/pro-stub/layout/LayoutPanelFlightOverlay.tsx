import React from 'react'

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

export function computeLayoutFlightTransform(_panelRect: LayoutFlightRect): string {
  return 'translate3d(0px, 0px, 0) scale(1, 1)'
}

export interface LayoutPanelFlightOverlayProps {
  flights: LayoutPanelFlightItem[]
  onFlightComplete: (id: number) => void
}

/**
 * 开源构建最小降级存根（`@pro/layout/LayoutPanelFlightOverlay`，真实实现位于 `apps/desktop/pro/src/layout/`）
 */
export const LayoutPanelFlightOverlay: React.FC<LayoutPanelFlightOverlayProps> = () => null
LayoutPanelFlightOverlay.displayName = 'LayoutPanelFlightOverlayStub'
