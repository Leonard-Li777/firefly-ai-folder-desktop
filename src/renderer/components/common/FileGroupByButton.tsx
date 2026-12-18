import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Layers } from 'lucide-react'
import { t } from '@app/languages'
import { cn } from '../../lib/utils'
import { useFileExplorerStore } from '../../stores/app-store'
import type { StickyGroupMode } from '../file-explorer/FileList/types'

export interface FileGroupByButtonProps {
  /** 当前视图模式（waterfall 瀑布流不适用分组，自动隐藏） */
  viewMode?: string
  className?: string
}

/**
 * 列表吸顶分组快捷下拉按钮（同步 useFileExplorerStore.groupBy）
 * 可直接置于搜索页或文件列表顶部工具栏，一键切换「不分组 / 修改时间 / 分析时间 / 文件类型 / 分析状态 / AI 主题 / 聚类分组」。
 */
export const FileGroupByButton: React.FC<FileGroupByButtonProps> = React.memo(
  ({ viewMode, className }) => {
    const groupBy = useFileExplorerStore(s => s.groupBy)
    const setGroupBy = useFileExplorerStore(s => s.setGroupBy)
    const [isOpen, setIsOpen] = useState(false)
    const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 })
    const buttonRef = useRef<HTMLButtonElement>(null)
    const popoverRef = useRef<HTMLDivElement>(null)

    const updatePosition = useCallback(() => {
      if (!buttonRef.current) return
      const rect = buttonRef.current.getBoundingClientRect()
      const menuWidth = 148
      setCoords({
        top: rect.bottom + 6,
        left: Math.min(window.innerWidth - menuWidth - 12, Math.max(12, rect.right - menuWidth))
      })
    }, [])

    const toggleOpen = useCallback(
      (e: React.MouseEvent) => {
        e.stopPropagation()
        setIsOpen(prev => {
          if (!prev) updatePosition()
          return !prev
        })
      },
      [updatePosition]
    )

    useEffect(() => {
      if (!isOpen) return
      const handleClickOutside = (e: MouseEvent) => {
        if (
          popoverRef.current &&
          !popoverRef.current.contains(e.target as Node) &&
          buttonRef.current &&
          !buttonRef.current.contains(e.target as Node)
        ) {
          setIsOpen(false)
        }
      }
      const handleClose = () => setIsOpen(false)
      document.addEventListener('mousedown', handleClickOutside)
      window.addEventListener('resize', handleClose)
      window.addEventListener('scroll', handleClose, true)
      return () => {
        document.removeEventListener('mousedown', handleClickOutside)
        window.removeEventListener('resize', handleClose)
        window.removeEventListener('scroll', handleClose, true)
      }
    }, [isOpen])

    if (viewMode === 'waterfall') return null

    const options: Array<{ value: StickyGroupMode; label: string }> = [
      { value: 'none', label: t('不分组') },
      { value: 'date', label: t('修改时间') },
      { value: 'analyzed-date', label: t('分析时间') },
      { value: 'file-type', label: t('文件类型') },
      { value: 'analysis-status', label: t('分析状态') },
      { value: 'ai-topic', label: t('AI 主题') },
      { value: 'smart-cluster', label: t('聚类分组') }
    ]
    const activeOption = options.find(o => o.value === groupBy) ?? options[0]
    const isActive = groupBy !== 'none'

    return (
      <div className={cn('relative inline-flex items-center', className)}>
        <button
          ref={buttonRef}
          type="button"
          data-testid="toolbar-group-by-button"
          onClick={toggleOpen}
          title={t('列表吸顶分组')}
          className={cn(
            'h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap select-none',
            isActive
              ? 'border-primary/50 bg-primary/10 text-primary hover:bg-primary/15'
              : 'border-border/60 bg-muted/50 text-muted-foreground hover:text-foreground hover:bg-accent/60'
          )}
        >
          <Layers className="w-3.5 h-3.5 shrink-0 opacity-85" />
          <span>{isActive ? `${t('分组')}: ${activeOption.label}` : t('分组')}</span>
          <ChevronDown className="w-3 h-3 shrink-0 opacity-70" />
        </button>

        {isOpen &&
          createPortal(
            <div
              ref={popoverRef}
              style={{
                position: 'fixed',
                top: `${coords.top}px`,
                left: `${coords.left}px`,
                zIndex: 9999
              }}
              className="w-[148px] p-1 bg-popover/98 backdrop-blur-md text-popover-foreground border border-border/80 rounded-xl shadow-xl animate-in fade-in-50 zoom-in-95 duration-120 select-none"
            >
              <div className="px-2 py-1 text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">
                {t('列表吸顶分组')}
              </div>
              {options.map(opt => {
                const selected = groupBy === opt.value
                return (
                  <button
                    key={opt.value}
                    type="button"
                    data-testid={`toolbar-group-option-${opt.value}`}
                    onClick={e => {
                      e.stopPropagation()
                      setGroupBy(opt.value)
                      setIsOpen(false)
                    }}
                    className={cn(
                      'w-full px-2 py-1.5 rounded-lg text-xs flex items-center justify-between gap-2 cursor-pointer transition-colors text-left',
                      selected
                        ? 'bg-primary/10 text-primary font-semibold'
                        : 'text-foreground/85 hover:bg-accent/60'
                    )}
                  >
                    <span className="truncate">{opt.label}</span>
                    {selected && <Check className="w-3.5 h-3.5 text-primary shrink-0" />}
                  </button>
                )
              })}
            </div>,
            document.body
          )}
      </div>
    )
  }
)

FileGroupByButton.displayName = 'FileGroupByButton'
