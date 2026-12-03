import React from 'react'

export interface FloatingSelectionDockProps {
  selectedCount: number
  totalSizeLabel: string
  summaryLabel: string
  analyzeLabel: string
  renameLabel: string
  tagLabel: string
  organizeLabel: string
  clearLabel: string
  analyzeDisabled?: boolean
  workbenchDisabled?: boolean
  offsetBottom?: boolean
  onAnalyze: () => void
  onBatchRename: () => void
  onBatchTag: () => void
  onBatchOrganize: () => void
  onClearSelection: () => void
}

/**
 * 开源构建最小降级存根（`@pro/perf/floating-selection-dock`，真实实现位于 `apps/desktop/pro/src/perf/`）
 */
export const FloatingSelectionDock: React.FC<FloatingSelectionDockProps> = () => null
FloatingSelectionDock.displayName = 'FloatingSelectionDockStub'
