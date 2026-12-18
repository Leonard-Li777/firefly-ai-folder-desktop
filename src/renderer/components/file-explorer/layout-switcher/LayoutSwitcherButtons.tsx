import React, { useState, useRef, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { ListOrdered, RotateCcw } from 'lucide-react'
import { MaterialIcon, cn } from '../../../lib/utils'
import i18nScope, { t } from '../../../../languages'
import { LayoutKey, PAGE_IDS } from './types'
import {
  LAYOUT_PRESETS,
  getPageLayouts,
  getPageDefaultLayout,
  isLayoutSwitcherEnabled,
  getLayoutLabel,
  MAX_COMMON_LAYOUT_COUNT
} from './layout-presets'
import { LayoutPresetIcon } from './LayoutPresetIcon'
import { resetCurrentPageLayout } from './reset-layout'
import { useLayoutSwitcherStore } from '../../../stores/layout-switcher-store'
import { useVirtualDirectoryStore } from '../../../stores/virtual-directory-store'
import { useAnalysisQueueStore } from '../../../stores/analysis-queue-store'

/** 布局切换按钮组 DOM 锚点属性（供布局区域开关飞入/飞出动画定位） */
export const LAYOUT_SWITCHER_ANCHOR_ATTR = 'layout-switcher-group'
export const LAYOUT_SWITCHER_ANCHOR_SELECTOR = `[data-layout-anchor="${LAYOUT_SWITCHER_ANCHOR_ATTR}"]`
export const LAYOUT_ANCHOR_PULSE_EVENT = 'firefly:layout-anchor-pulse'

export function dispatchLayoutAnchorPulse(direction: 'open' | 'close'): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(
    new CustomEvent<{ direction: 'open' | 'close' }>(LAYOUT_ANCHOR_PULSE_EVENT, {
      detail: { direction }
    })
  )
}

export interface LayoutSwitcherButtonsProps {
  activePageId?: string
  layoutPageId?: string
  className?: string
}

export const LayoutSwitcherButtons: React.FC<LayoutSwitcherButtonsProps> = ({
  activePageId,
  layoutPageId,
  className
}) => {
  const targetPageId = layoutPageId ?? activePageId ?? ''
  const isEnabled = isLayoutSwitcherEnabled(targetPageId)
  const allowedPresets = useMemo(() => getPageLayouts(targetPageId), [targetPageId])

  const currentWorkspaceDirectory = useVirtualDirectoryStore(s => s.currentWorkspaceDirectory)
  const isSearchOverlay = targetPageId === PAGE_IDS.SEARCH_OVERLAY
  const currentWorkspaceId = isSearchOverlay
    ? null
    : (currentWorkspaceDirectory?.workspace_id ?? currentWorkspaceDirectory?.id)
  const currentWorkspaceConfig = isSearchOverlay
    ? null
    : currentWorkspaceDirectory?.workspace_config

  const currentKey = useLayoutSwitcherStore(s =>
    s.getEffectiveLayout(targetPageId, currentWorkspaceId, currentWorkspaceConfig)
  )
  const isCustomSubset = useLayoutSwitcherStore(s => {
    const key = s.getEffectiveLayout(targetPageId, currentWorkspaceId, currentWorkspaceConfig)
    const preset = LAYOUT_PRESETS[key]
    if (!preset) return false
    const panels = s.getVisiblePanels(targetPageId, currentWorkspaceId, currentWorkspaceConfig)
    return Boolean(panels && panels.length < preset.panels.length)
  })
  const setPageLayout = useLayoutSwitcherStore(s => s.setPageLayout)

  const [isDropdownOpen, setIsDropdownOpen] = useState(false)
  const [anchorPulse, setAnchorPulse] = useState<'open' | 'close' | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const [dropdownPos, setDropdownPos] = useState<{ top: number; right: number }>({
    top: 0,
    right: 0
  })

  // 常用区确定性规则：严格锁定前 3 项，按固定能力顺序排布（单选按钮组风格，选中后位置恒定，严禁跳位）
  const commonKeys = useMemo(() => {
    return allowedPresets.slice(0, MAX_COMMON_LAYOUT_COUNT)
  }, [allowedPresets])

  // 当前激活项是否属于下拉折叠项中
  const isMoreActive = useMemo(() => {
    return !commonKeys.includes(currentKey)
  }, [commonKeys, currentKey])

  // 打开下拉时计算定位
  const toggleDropdown = () => {
    if (!isDropdownOpen && triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      setDropdownPos({
        top: rect.bottom + 6,
        right: window.innerWidth - rect.right
      })
    }
    setIsDropdownOpen(prev => !prev)
  }

  // 点击外部关闭下拉（放行触发按钮与 Portal 浮层内的正常点击）
  useEffect(() => {
    if (!isDropdownOpen) return

    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (dropdownRef.current && dropdownRef.current.contains(target))
      ) {
        return
      }
      setIsDropdownOpen(false)
    }

    document.addEventListener('mousedown', handleClickOutside, true)
    return () => document.removeEventListener('mousedown', handleClickOutside, true)
  }, [isDropdownOpen])

  // 监听布局区域飞入/飞出事件，对布局按钮组触发一次引导性高亮脉冲
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const handlePulse = (event: Event) => {
      const direction = (event as CustomEvent<{ direction?: 'open' | 'close' }>).detail?.direction
      setAnchorPulse(direction === 'open' ? 'open' : 'close')
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        setAnchorPulse(null)
        timer = null
      }, 650)
    }
    window.addEventListener(LAYOUT_ANCHOR_PULSE_EVENT, handlePulse)
    return () => {
      window.removeEventListener(LAYOUT_ANCHOR_PULSE_EVENT, handlePulse)
      if (timer) clearTimeout(timer)
    }
  }, [])

  if (!isEnabled) {
    return null
  }

  return (
    <div
      data-testid="layout-switcher-group"
      data-layout-anchor={LAYOUT_SWITCHER_ANCHOR_ATTR}
      data-anchor-pulse={anchorPulse ?? undefined}
      role="radiogroup"
      aria-label={t('布局切换')}
      className={cn(
        'inline-flex items-center gap-0.5 p-0.5 rounded-full border backdrop-blur-sm shadow-2xs transition-all duration-300',
        anchorPulse
          ? 'border-primary/70 bg-primary/15 dark:bg-primary/20 ring-2 ring-primary/60 scale-[1.04] shadow-[0_0_14px_rgba(59,130,246,0.35)]'
          : 'border-border/40 bg-muted/20',
        'no-drag select-none',
        className
      )}
      style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
    >
      {/* 常用区直达图标（胶囊按钮组风格，位置恒定不动） */}
      {commonKeys.map((key, index) => {
        const def = LAYOUT_PRESETS[key]
        if (!def) return null
        const isActive = currentKey === key
        const label = getLayoutLabel(key)

        return (
          <button
            key={key}
            type="button"
            role="radio"
            data-testid={`layout-btn-${key}`}
            aria-label={label}
            aria-checked={isActive}
            aria-pressed={isActive}
            title={label}
            onClick={() => setPageLayout(targetPageId, key, currentWorkspaceId)}
            className={cn(
              'relative flex items-center justify-center w-7 h-7 rounded-full transition-colors',
              'text-muted-foreground hover:text-foreground hover:bg-background/80',
              isActive && 'bg-background text-primary shadow-sm font-medium'
            )}
          >
            <LayoutPresetIcon
              layoutKey={key}
              icon={def.icon}
              className="text-[18px] w-[18px] h-[18px]"
            />
            {/* 自定义子集微小圆点指示 */}
            {isActive && isCustomSubset && (
              <span className="absolute bottom-1 right-1 w-1.5 h-1.5 rounded-full bg-primary" />
            )}
          </button>
        )
      })}

      {/* 更多布局下拉触发按钮 */}
      {allowedPresets.length > MAX_COMMON_LAYOUT_COUNT && (
        <button
          ref={triggerRef}
          type="button"
          data-testid="layout-switcher-more-btn"
          aria-label={t('更多布局')}
          aria-expanded={isDropdownOpen}
          title={t('更多布局')}
          onClick={toggleDropdown}
          className={cn(
            'relative flex items-center justify-center w-6 h-7 rounded-full text-muted-foreground transition-colors',
            'hover:text-foreground hover:bg-background/80',
            isDropdownOpen && 'bg-background text-foreground',
            isMoreActive && !isDropdownOpen && 'text-primary bg-background/50 font-medium'
          )}
        >
          <MaterialIcon icon="expand_more" className="text-[16px]" />
          {isMoreActive && (
            <span className="absolute bottom-1 right-1 w-1.5 h-1.5 rounded-full bg-primary" />
          )}
        </button>
      )}

      {/* 下拉菜单 (Portal 至 document.body，z-index: 60) */}
      {isDropdownOpen &&
        createPortal(
          <div
            ref={dropdownRef}
            data-testid="layout-switcher-dropdown"
            role="radiogroup"
            aria-label={t('选择页面布局')}
            className={cn(
              'fixed z-[60] min-w-[188px] p-1.5 rounded-xl border border-border/70 bg-popover/98 backdrop-blur-md text-popover-foreground shadow-xl ring-1 ring-black/5 dark:ring-white/10',
              'animate-in fade-in-0 zoom-in-95 duration-150 no-drag select-none'
            )}
            style={
              {
                top: `${dropdownPos.top}px`,
                right: `${dropdownPos.right}px`,
                WebkitAppRegion: 'no-drag'
              } as React.CSSProperties
            }
          >
            <div className="px-2 py-1 text-[11px] font-semibold text-muted-foreground/80 mb-0.5">
              {t('选择页面布局')}
            </div>
            <div className="space-y-0.5">
              {allowedPresets.map(key => {
                const def = LAYOUT_PRESETS[key]
                if (!def) return null
                const isActive = currentKey === key
                const label = getLayoutLabel(key)

                return (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    data-testid={`dropdown-item-${key}`}
                    onClick={() => {
                      setPageLayout(targetPageId, key, currentWorkspaceId)
                      setIsDropdownOpen(false)
                    }}
                    className={cn(
                      'flex items-center w-full gap-2 px-2 py-1.5 text-xs rounded-lg transition-colors cursor-pointer group',
                      'hover:bg-accent/70 hover:text-accent-foreground',
                      isActive && 'bg-primary/10 text-primary font-medium'
                    )}
                  >
                    <span
                      className={cn(
                        'w-6 h-6 rounded-md flex items-center justify-center shrink-0 transition-colors',
                        isActive
                          ? 'bg-primary/15 text-primary'
                          : 'bg-muted/60 text-muted-foreground group-hover:text-foreground'
                      )}
                    >
                      <LayoutPresetIcon
                        layoutKey={key}
                        icon={def.icon}
                        className="text-[15px] w-[15px] h-[15px]"
                      />
                    </span>
                    <span className="flex-1 text-left">{label}</span>
                    {isActive && <MaterialIcon icon="check" className="text-[14px] text-primary" />}
                  </button>
                )
              })}
            </div>

            <div className="my-1.5 border-t border-border/40 mx-1" />

            <div className="px-2 py-1 text-[11px] font-semibold text-muted-foreground/80 mb-0.5">
              {t('快捷工具')}
            </div>
            <div className="space-y-0.5">
              <button
                type="button"
                data-testid="layout-dropdown-analysis-queue"
                onClick={() => {
                  useAnalysisQueueStore.getState().toggleQueue()
                  setIsDropdownOpen(false)
                }}
                className="flex items-center w-full gap-2 px-2 py-1.5 text-xs rounded-lg transition-colors cursor-pointer text-muted-foreground hover:text-foreground hover:bg-accent/70 group"
              >
                <span className="w-6 h-6 rounded-md bg-muted/60 flex items-center justify-center shrink-0 group-hover:bg-primary/10 transition-colors">
                  <ListOrdered className="w-3.5 h-3.5 opacity-80 group-hover:opacity-100 text-primary transition-all" />
                </span>
                <span className="flex-1 text-left font-medium">{t('分析队列')}</span>
              </button>

              <button
                type="button"
                data-testid="layout-dropdown-reset-layout"
                onClick={() => {
                  setIsDropdownOpen(false)
                  resetCurrentPageLayout(window.location.pathname, targetPageId)
                }}
                className="flex items-center w-full gap-2 px-2 py-1.5 text-xs rounded-lg transition-colors cursor-pointer text-muted-foreground hover:text-foreground hover:bg-accent/70 group"
              >
                <span className="w-6 h-6 rounded-md bg-muted/60 flex items-center justify-center shrink-0 group-hover:bg-accent transition-colors">
                  <RotateCcw className="w-3.5 h-3.5 opacity-80 group-hover:opacity-100 transition-all" />
                </span>
                <span className="flex-1 text-left font-medium">{t('重置布局')}</span>
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
