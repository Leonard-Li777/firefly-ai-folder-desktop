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
 * 多选底部悬浮操作坞 —— 开源侧直通存根（`@pro/perf/floating-selection-dock`）
 */
export const FloatingSelectionDock: React.FC<FloatingSelectionDockProps> = React.memo(
  ({
    selectedCount,
    totalSizeLabel,
    summaryLabel,
    analyzeLabel,
    renameLabel,
    tagLabel,
    organizeLabel,
    clearLabel,
    analyzeDisabled = false,
    workbenchDisabled = false,
    offsetBottom = false,
    onAnalyze,
    onBatchRename,
    onBatchTag,
    onBatchOrganize,
    onClearSelection
  }) => {
    if (selectedCount < 2) return null

    return (
      <div
        data-testid="floating-selection-dock"
        className={`absolute left-1/2 -translate-x-1/2 z-40 flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-border/80 bg-background/95 backdrop-blur-md shadow-lg text-xs select-none ${
          offsetBottom ? 'bottom-12' : 'bottom-3'
        }`}
        onMouseDown={e => e.stopPropagation()}
        onClick={e => e.stopPropagation()}
      >
        <span className="font-medium text-foreground whitespace-nowrap px-1">
          {summaryLabel}
          {totalSizeLabel ? ` · ${totalSizeLabel}` : ''}
        </span>
        <span className="h-3.5 w-[1px] bg-border/60" />
        <button
          type="button"
          disabled={analyzeDisabled}
          onClick={onAnalyze}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-full hover:bg-primary/15 text-foreground disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          <span className="material-icons text-[14px] text-primary">refresh</span>
          <span>{analyzeLabel}</span>
        </button>
        <button
          type="button"
          disabled={workbenchDisabled}
          onClick={onBatchRename}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-full hover:bg-primary/15 text-foreground disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          <span className="material-icons text-[14px] text-primary">drive_file_rename_outline</span>
          <span>{renameLabel}</span>
        </button>
        <button
          type="button"
          disabled={workbenchDisabled}
          onClick={onBatchTag}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-full hover:bg-primary/15 text-foreground disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          <span className="material-icons text-[14px] text-primary">label</span>
          <span>{tagLabel}</span>
        </button>
        <button
          type="button"
          disabled={workbenchDisabled}
          onClick={onBatchOrganize}
          className="inline-flex items-center gap-1 px-2 py-1 rounded-full hover:bg-primary/15 text-foreground disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          <span className="material-icons text-[14px] text-primary">auto_fix_high</span>
          <span>{organizeLabel}</span>
        </button>
        <span className="h-3.5 w-[1px] bg-border/60" />
        <button
          type="button"
          onClick={onClearSelection}
          title={clearLabel}
          className="inline-flex items-center justify-center w-6 h-6 rounded-full hover:bg-destructive/15 text-muted-foreground hover:text-destructive cursor-pointer transition-colors"
        >
          <span className="material-icons text-[14px]">close</span>
        </button>
      </div>
    )
  }
)

FloatingSelectionDock.displayName = 'FloatingSelectionDock'
