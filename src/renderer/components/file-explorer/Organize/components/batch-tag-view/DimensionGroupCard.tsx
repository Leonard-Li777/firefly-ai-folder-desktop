import type { DimensionTag } from '@firefly/types'
import React, { useMemo, useState, useEffect } from 'react'
import { t } from '@app/languages'
import { MaterialIcon, cn } from '../../../../../lib/utils'
import { Button } from '../../../../ui/button'
import { Input } from '../../../../ui/input'
import { Badge } from '../../../../ui/badge'
import { TagPill } from './TagPill'
import { getTagPillKey, isMutexSingleGroup } from './dimension-utils'
import type { DimensionGroupCardProps } from './types'

/**
 * 大规模泛维度（如内容标签、作者）首屏默认渲染上限与单次展开步长，
 * 避免一次性挂载/卸载数千~上万个 TagPill DOM 节点导致进入工作台及返回首页卡死。
 */
const INITIAL_VISIBLE_TAGS = 80
const SEARCH_VISIBLE_TAGS = 200
const LOAD_MORE_STEP = 200

/**
 * 单个维度分组卡片组件 (React.memo)
 * 仅在其自身标签、三态状态或被聚焦文件命中的标签变化时重绘，避免全量维度树重绘
 */
export const DimensionGroupCard: React.FC<DimensionGroupCardProps> = React.memo(
  ({
    group,
    isPan,
    isSearching = false,
    groupNewTags,
    isInputActive,
    isInspecting,
    inputVal,
    tagStates,
    tagFileCounts,
    totalFilesCount,
    inspectedTagSet,
    hasInspected,
    onToggleTag,
    onDeleteExistingTag,
    onBatchSetTags,
    onStartAddNewTag,
    onCancelAddNewTag,
    onInputChange,
    onSubmitAddNewTag,
    onRemoveNewTag
  }) => {
    const groupTags = group.tags || []
    const groupNameLower = group.name.trim().toLowerCase()
    const defaultLimit = isSearching ? SEARCH_VISIBLE_TAGS : INITIAL_VISIBLE_TAGS
    const [visibleLimit, setVisibleLimit] = useState<number>(defaultLimit)

    // 搜索状态切换或维度切换时重置展示窗口，防止上次展开全量残留
    useEffect(() => {
      setVisibleLimit(defaultLimit)
    }, [group.id, defaultLimit])

    // 渐进渲染切片：始终保留已操作（add_all/remove_all）及当前聚焦文件命中的标签，
    // 其余按已排好序的命中数优先级截取前 visibleLimit 个，保证交互零丢态且 DOM 可控
    const { visibleTags, hiddenCount } = useMemo(() => {
      if (groupTags.length <= visibleLimit) {
        return {
          visibleTags: groupTags.map((tag, idx) => ({ tag, idx })),
          hiddenCount: 0
        }
      }

      const selected: Array<{ tag: DimensionTag; idx: number }> = []
      const priority: Array<{ tag: DimensionTag; idx: number }> = []
      let regularCount = 0

      for (let i = 0; i < groupTags.length; i++) {
        const tag = groupTags[i]
        const tagKey = `${group.id}::${tag.tagValue}`
        const isActiveState = Boolean(tagStates[tagKey] && tagStates[tagKey] !== 'initial')
        const tagLower = hasInspected ? tag.tagValue.trim().toLowerCase() : ''
        const isOwned = hasInspected
          ? inspectedTagSet.has(tagLower) ||
            inspectedTagSet.has(`${group.id}::${tagLower}`) ||
            inspectedTagSet.has(`${groupNameLower}::${tagLower}`)
          : false

        if (isActiveState || isOwned) {
          priority.push({ tag, idx: i })
        } else if (regularCount < visibleLimit) {
          selected.push({ tag, idx: i })
          regularCount++
        }
      }

      // 将优先标签与常规切片合并（按原始顺序保持稳定排布）
      const merged = priority.length > 0 ? [...priority, ...selected] : selected
      if (priority.length > 0) {
        merged.sort((a, b) => a.idx - b.idx)
      }

      return {
        visibleTags: merged,
        hiddenCount: Math.max(0, groupTags.length - merged.length)
      }
    }, [
      groupTags,
      visibleLimit,
      group.id,
      groupNameLower,
      tagStates,
      hasInspected,
      inspectedTagSet
    ])

    return (
      <div className="space-y-3 p-4 rounded-2xl bg-card/60 border border-border/50 shadow-2xs hover:border-border/80 transition-colors [content-visibility:auto] [contain-intrinsic-size:auto_140px]">
        {/* 维度头部与快捷全选 */}
        <div className="flex flex-nowrap items-center justify-between gap-2 min-w-0">
          <div className="flex flex-nowrap items-center gap-2 min-w-0 flex-1">
            <span className="text-xs font-bold text-foreground/90 truncate" title={group.name}>
              {group.name}
            </span>
            <Badge
              variant="outline"
              className="text-[10px] h-4.5 px-1.5 font-normal bg-background/80 shrink-0 whitespace-nowrap"
            >
              {t('{count} 个标签', {
                count: groupTags.length + groupNewTags.length
              })}
            </Badge>
            {isPan && (
              <Badge
                variant="secondary"
                className="text-[9px] px-1 py-0 h-4 bg-primary/10 text-primary border border-primary/20 font-medium shrink-0 whitespace-nowrap"
              >
                {t('泛维度')}
              </Badge>
            )}
          </div>

          {/* 维度快捷操作 */}
          {groupTags.length > 0 && (
            <div className="flex flex-nowrap items-center gap-1 opacity-80 hover:opacity-100 transition-opacity shrink-0">
              {/* D-02：单选/unknown 维度不渲染「全附」按钮，改为不可点纯文本提示。
                  不用 disabled 按钮——它仍是可聚焦的死控件，读屏会念成「按不动的按钮」。 */}
              {isMutexSingleGroup(group) ? (
                <span
                  className="text-[11px] text-muted-foreground/70 px-1.5 py-0.5 select-none whitespace-nowrap shrink-0"
                  title={t('该维度为单选维度，一次只能附加一个标签')}
                >
                  {t('选一个')}
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onBatchSetTags(group, 'add_all')}
                  className="text-[11px] text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 px-1.5 py-0.5 rounded-md hover:bg-emerald-500/10 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  title={t('全部附加该维度下的所有标签')}
                >
                  {t('全附')}
                </button>
              )}
              <span className="text-muted-foreground/30 text-xs shrink-0">|</span>
              <button
                type="button"
                onClick={() => onBatchSetTags(group, 'initial')}
                className="text-[11px] text-muted-foreground hover:text-foreground px-1.5 py-0.5 rounded-md hover:bg-muted transition-colors cursor-pointer whitespace-nowrap shrink-0"
                title={t('恢复该维度默认状态')}
              >
                {t('恢复')}
              </button>
            </div>
          )}
        </div>

        {/* 标签流动排布 */}
        <div className="flex flex-wrap gap-2 items-center">
          {/* 仅泛维度允许新建标签 */}
          {isPan &&
            (isInputActive ? (
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-background rounded-xl border border-primary/60 shadow-xs animate-in zoom-in-95 duration-150">
                <Input
                  autoFocus
                  disabled={isInspecting}
                  value={inputVal}
                  onChange={e => onInputChange(e.target.value)}
                  onBlur={() => {
                    if (inputVal.trim() && !isInspecting) {
                      onSubmitAddNewTag(group.id)
                    }
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !isInspecting) onSubmitAddNewTag(group.id)
                    if (e.key === 'Escape' && !isInspecting) {
                      onCancelAddNewTag()
                    }
                  }}
                  placeholder={t('输入新标签名...')}
                  className="h-5.5 text-xs w-28 border-0 bg-transparent p-0 focus-visible:ring-0"
                />
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={isInspecting}
                  className="h-5.5 w-5.5 text-primary hover:text-primary hover:bg-primary/10 rounded-md cursor-pointer"
                  onClick={() => !isInspecting && onSubmitAddNewTag(group.id)}
                >
                  {isInspecting ? (
                    <MaterialIcon icon="sync" className="text-xs animate-spin" />
                  ) : (
                    <MaterialIcon icon="check" className="text-xs" />
                  )}
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  disabled={isInspecting}
                  className="h-5.5 w-5.5 text-muted-foreground hover:text-foreground rounded-md cursor-pointer"
                  onClick={onCancelAddNewTag}
                >
                  <MaterialIcon icon="close" className="text-xs" />
                </Button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => onStartAddNewTag(group.id)}
                className={cn(
                  'inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-semibold',
                  'border border-dashed border-primary/50 hover:border-primary text-primary hover:bg-primary/10',
                  'transition-all duration-200 cursor-pointer shadow-2xs'
                )}
              >
                <MaterialIcon icon="add" className="text-xs" />
                <span>{t('新建标签')}</span>
              </button>
            ))}

          {/* 新建标签徽章 */}
          {groupNewTags.map((name, nIdx) => (
            <span
              key={nIdx}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold bg-emerald-500/15 border border-emerald-500/40 text-emerald-600 dark:text-emerald-400 shadow-2xs animate-in zoom-in-95 duration-150"
            >
              <MaterialIcon icon="add_circle" className="text-xs" />
              <span>{name}</span>
              <Badge
                variant="secondary"
                className="text-[9px] px-1 py-0 h-3.5 bg-emerald-500/20 text-emerald-600 dark:text-emerald-300 font-normal"
              >
                {t('待附加')}
              </Badge>
              <MaterialIcon
                icon="close"
                onClick={() => onRemoveNewTag(group.id, name)}
                className="text-xs cursor-pointer hover:text-destructive transition-colors ml-0.5"
              />
            </span>
          ))}

          {/* 已有标签列表 - 渐进切片 + React.memo 的 TagPill 杜绝海量 DOM 挂载/卸载卡顿 */}
          {visibleTags.map(({ tag, idx: tagIndex }) => {
            const tagKey = `${group.id}::${tag.tagValue}`
            const count = tagFileCounts[tag.tagValue] || 0
            const state = tagStates[tagKey] || 'initial'

            const isOwnedByInspected = hasInspected
              ? inspectedTagSet.has(tag.tagValue.trim().toLowerCase()) ||
                inspectedTagSet.has(`${group.id}::${tag.tagValue.trim().toLowerCase()}`) ||
                inspectedTagSet.has(`${groupNameLower}::${tag.tagValue.trim().toLowerCase()}`)
              : false

            return (
              <TagPill
                key={getTagPillKey(group.id, tag, tagIndex)}
                dimId={group.id}
                tagName={tag.tagValue}
                tagKey={tagKey}
                count={count}
                totalFilesCount={totalFilesCount}
                state={state}
                isOwnedByInspected={isOwnedByInspected}
                isPan={isPan}
                onToggle={onToggleTag}
                onDelete={onDeleteExistingTag}
              />
            )
          })}

          {/* 超出首屏上限时的分批展开控制（仍支持顶栏搜索直接命中全部标签） */}
          {hiddenCount > 0 && (
            <div className="w-full pt-2 mt-1 border-t border-border/30 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-[11px] text-muted-foreground tabular-nums">
                {t('已显示 {shown} / {total} 个标签（可直接搜索定位其余标签）', {
                  shown: visibleTags.length,
                  total: groupTags.length
                })}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setVisibleLimit(prev => prev + LOAD_MORE_STEP)}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:text-primary/80 px-2.5 py-1 rounded-lg bg-primary/10 hover:bg-primary/15 transition-colors cursor-pointer"
                >
                  <MaterialIcon icon="expand_more" className="text-xs" />
                  <span>
                    {t('展开更多 (+{count})', {
                      count: Math.min(LOAD_MORE_STEP, hiddenCount)
                    })}
                  </span>
                </button>
                {hiddenCount > LOAD_MORE_STEP && (
                  <button
                    type="button"
                    onClick={() => setVisibleLimit(groupTags.length)}
                    className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground px-2 py-1 rounded-lg hover:bg-muted transition-colors cursor-pointer"
                  >
                    <span>{t('展开全部 ({count})', { count: hiddenCount })}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    )
  }
)

DimensionGroupCard.displayName = 'DimensionGroupCard'
