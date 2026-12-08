import React,{ useCallback,useMemo,useState,useEffect,useRef } from 'react'
import { DimensionGroup,SelectedTag,UnionMode } from '@firefly/types'
import { MaterialIcon,cn } from '../../lib/utils'
import { DimensionTreeNode } from './AnalyzedDirectory/types'
import { t } from '@app/languages'
import { observeElementResize } from '../common/SplitPane/resize-state'
import {
makeTagKey,buildDimensionTree,
getVisibleAndHiddenTags,getAllKeys,
migrateTagKeysAcrossScale
} from './dimension-tree-utils'
import { useDimensionTreeFlatRows } from './useDimensionTreeFlatRows'

import {
EMPTY_PAN_DIMENSION_IDS,
collectDefaultCollapsedTagKeys,
type DimensionTreeSidebarProps
} from './DimensionTreeSidebar/types'
import { DimensionTreeRow } from './DimensionTreeSidebar/DimensionTreeRow'
import { useClusterContextMenu } from './DimensionTreeSidebar/useClusterContextMenu'
import { ClusterContextMenu } from './DimensionTreeSidebar/ClusterContextMenu'

export type { DimensionTreeSidebarProps }

const DimensionTreeSidebarInner: React.FC<DimensionTreeSidebarProps> = ({
  dimensionGroups,
  pathCountMap,
  showEmptyTags = false,
  panDimensionIds = EMPTY_PAN_DIMENSION_IDS,
  isExportMode = false,
  showSelectAll = false,
  storageKey,
  workspacePath,
  onSelectionChange,
  onModeChange,
  onTagClick,
  className,
  initialUnionMode = 'union',
  isFiltering = false,
  workspaceId,
  onClusterOverrideApplied
}) => {
  // 1. Internal states
  const [lastInteractedRowId, setLastInteractedRowId] = useState<string | null>(null)
  const prevIsFilteringRef = useRef(isFiltering)
  const {
    clusterContextMenu,
    setClusterContextMenu,
    isRenamingCluster,
    setIsRenamingCluster,
    renameClusterInput,
    setRenameClusterInput,
    handleOpenClusterContextMenu,
    applyClusterOverrideAction,
    clusterGroupsInActiveRoot
  } = useClusterContextMenu({
    dimensionGroups,
    workspaceId,
    workspacePath,
    onClusterOverrideApplied
  })

  // 仅在筛选加载由 true 回到 false 时清空目标行，避免点击瞬间（isFiltering 尚未变 true 前）误清
  useEffect(() => {
    if (prevIsFilteringRef.current && !isFiltering) {
      setLastInteractedRowId(null)
    }
    prevIsFilteringRef.current = isFiltering
  }, [isFiltering])

  const renderRevRef = useRef(0)
  renderRevRef.current += 1

  const [selectedTags, setSelectedTags] = useState<Set<string>>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_selectedTags`)
        if (saved) return new Set<string>(JSON.parse(saved))
      } catch (error) {
        console.error('Failed to load selected tags from localStorage:', error)
      }
    }
    return new Set<string>()
  })

  const [selectionStack, setSelectionStack] = useState<string[]>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_selectionStack`)
        if (saved) return JSON.parse(saved)
      } catch (error) {
        console.error('Failed to load selection stack from localStorage:', error)
      }
    }
    return []
  })

  const [parentTagMap, setParentTagMap] = useState<Map<string, string[]>>(() => {
    if (storageKey && isExportMode) {
      try {
        const saved = localStorage.getItem(`${storageKey}_parentTagMap`)
        if (saved) return new Map<string, string[]>(JSON.parse(saved))
      } catch (error) {
        console.error('Failed to load parent tag map from localStorage:', error)
      }
    }
    return new Map<string, string[]>()
  })

  const [unionMode, setUnionMode] = useState<UnionMode>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_unionMode`)
        if (saved === 'union' || saved === 'intersection') return saved
      } catch {}
    }
    return initialUnionMode
  })

  const [collapsedDimensionGroups, setCollapsedDimensionGroups] = useState<Set<number>>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_collapsedDimensionGroups`)
        if (saved) return new Set<number>(JSON.parse(saved))
      } catch {}
    }
    return new Set<number>()
  })

  const [currentTag, setCurrentTag] = useState<SelectedTag | null>(null)

  // 记录是否已完成初次挂载与外部持久化注入 (B-2 修复)
  const isInitializedRef = useRef(false)

  // 标签树层级深度刻度状态 (2~10 刻度，ADR-0034 §4 推荐默认 8 级，最小 2 级)
  const [maxScaleDepth, setMaxScaleDepth] = useState<number>(() => {
    if (storageKey) {
      try {
        const saved = localStorage.getItem(`${storageKey}_maxScaleDepth`)
        if (saved) {
          const val = Number(saved)
          if (val >= 2 && val <= 10) return val
        }
      } catch {}
    }
    return 8
  })

  useEffect(() => {
    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_maxScaleDepth`, String(maxScaleDepth))
      } catch {}
    }
  }, [storageKey, maxScaleDepth])

  const onSelectionChangeRef = useRef(onSelectionChange)
  useEffect(() => {
    onSelectionChangeRef.current = onSelectionChange
  }, [onSelectionChange])

  const onTagClickRef = useRef(onTagClick)
  useEffect(() => {
    onTagClickRef.current = onTagClick
  }, [onTagClick])

  const onModeChangeRef = useRef(onModeChange)
  useEffect(() => {
    onModeChangeRef.current = onModeChange
  }, [onModeChange])

  // 保存/恢复 export 模式的多选标签
  const savedExportTagsRef = useRef<{
    selectedTags: Set<string>
    selectionStack: string[]
    parentTagMap: Map<string, string[]>
  }>({
    selectedTags: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_selectedTags`)
            return s ? new Set<string>(JSON.parse(s)) : new Set<string>()
          } catch {
            return new Set<string>()
          }
        })()
      : new Set<string>(),
    selectionStack: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_selectionStack`)
            return s ? (JSON.parse(s) as string[]) : []
          } catch {
            return []
          }
        })()
      : [],
    parentTagMap: storageKey
      ? (() => {
          try {
            const s = localStorage.getItem(`${storageKey}_parentTagMap`)
            return s ? new Map<string, string[]>(JSON.parse(s)) : new Map<string, string[]>()
          } catch {
            return new Map<string, string[]>()
          }
        })()
      : new Map<string, string[]>()
  })

  const selectedTagsRef = useRef(selectedTags)
  selectedTagsRef.current = selectedTags
  const selectionStackRef = useRef(selectionStack)
  selectionStackRef.current = selectionStack
  const parentTagMapRef = useRef(parentTagMap)
  parentTagMapRef.current = parentTagMap

  const prevIsExportModeRef = useRef(isExportMode)
  useEffect(() => {
    if (prevIsExportModeRef.current && !isExportMode) {
      // export → browse：保存多选标签，清空当前状态让单选模式独立运行
      savedExportTagsRef.current = {
        selectedTags: new Set(selectedTagsRef.current),
        selectionStack: [...selectionStackRef.current],
        parentTagMap: new Map(parentTagMapRef.current)
      }
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
    } else if (!prevIsExportModeRef.current && isExportMode) {
      // browse → export：恢复之前保存的多选标签
      const saved = savedExportTagsRef.current
      if (saved.selectedTags.size > 0) {
        setSelectedTags(saved.selectedTags)
        setSelectionStack(saved.selectionStack)
        setParentTagMap(saved.parentTagMap)

        if (storageKey) {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(saved.selectedTags))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(saved.selectionStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(saved.parentTagMap.entries()))
          )
        }

        if (onSelectionChangeRef.current) {
          onSelectionChangeRef.current(saved.selectedTags, 'toggle', saved.parentTagMap)
        }
      }
    }
    prevIsExportModeRef.current = isExportMode
  }, [isExportMode, storageKey])

  // 2. Reset states if workspacePath changes
  const lastWorkspacePathRef = useRef(workspacePath)
  useEffect(() => {
    if (workspacePath !== lastWorkspacePathRef.current) {
      isInitializedRef.current = false
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)
      setLastInteractedRowId(null)
      savedExportTagsRef.current = {
        selectedTags: new Set(),
        selectionStack: [],
        parentTagMap: new Map()
      }

      if (storageKey) {
        localStorage.removeItem(`${storageKey}_selectedTags`)
        localStorage.removeItem(`${storageKey}_selectionStack`)
        localStorage.removeItem(`${storageKey}_parentTagMap`)
        localStorage.removeItem(`${storageKey}_unionMode`)
        localStorage.removeItem(`${storageKey}_collapsedDimensionGroups`)
      }

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
      lastWorkspacePathRef.current = workspacePath
    }
  }, [workspacePath, storageKey])

  // Listen for workspace reset events
  useEffect(() => {
    const handleWorkspaceReset = () => {
      setSelectedTags(new Set())
      setSelectionStack([])
      setParentTagMap(new Map())
      setCurrentTag(null)
      setLastInteractedRowId(null)
      savedExportTagsRef.current = {
        selectedTags: new Set(),
        selectionStack: [],
        parentTagMap: new Map()
      }

      if (storageKey) {
        localStorage.removeItem(`${storageKey}_selectedTags`)
        localStorage.removeItem(`${storageKey}_selectionStack`)
        localStorage.removeItem(`${storageKey}_parentTagMap`)
        localStorage.removeItem(`${storageKey}_unionMode`)
        localStorage.removeItem(`${storageKey}_collapsedDimensionGroups`)
      }

      if (onSelectionChangeRef.current) {
        onSelectionChangeRef.current(new Set(), 'clear', new Map())
      }
    }

    window.addEventListener('workspace-reset', handleWorkspaceReset)
    return () => {
      window.removeEventListener('workspace-reset', handleWorkspaceReset)
    }
  }, [storageKey])

  // Notify parent on mount if there is any restored tag or unionMode
  useEffect(() => {
    if (onSelectionChangeRef.current && isExportMode && selectedTags.size > 0) {
      onSelectionChangeRef.current(selectedTags, 'toggle', parentTagMap)
    }
    if (onModeChangeRef.current) {
      onModeChangeRef.current(unionMode)
    }
  }, [])

  const toggleDimensionGroupCollapsed = useCallback(
    (id: number) => {
      setCollapsedDimensionGroups(prev => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        if (storageKey) {
          try {
            localStorage.setItem(
              `${storageKey}_collapsedDimensionGroups`,
              JSON.stringify(Array.from(next))
            )
          } catch {}
        }
        return next
      })
    },
    [storageKey]
  )

  const handleModeChangeInternal = useCallback(
    (mode: UnionMode) => {
      if (unionMode === mode) return
      setUnionMode(mode)
      if (storageKey) {
        try {
          localStorage.setItem(`${storageKey}_unionMode`, mode)
        } catch {}
      }
      onModeChangeRef.current?.(mode)
    },
    [unionMode, storageKey]
  )

  const isTagSelected = useCallback(
    (
      dimensionId: number,
      tagValue: string,
      parentTagValue?: string,
      viaParentCode?: string,
      isLifted?: boolean,
      codePath?: string,
      hostScopeCode?: string
    ): boolean => {
      if (isExportMode) {
        // 聚合行与直系实例行可能同父 code，key 必须带 liftCode 标记区分 (ADR-0034 §4 / M-4)；
        // 多父维度同名叶子跨分支优先带受控 hostScopeCode / codePath 消歧，杜绝跨语言/跨分支串选
        const key = makeTagKey(
          dimensionId,
          tagValue,
          parentTagValue,
          viaParentCode,
          isLifted,
          codePath,
          hostScopeCode
        )
        return selectedTags.has(key)
      } else {
        if (!currentTag) return false
        if (currentTag.dimensionId !== dimensionId || currentTag.tagValue !== tagValue) return false
        if (isLifted !== undefined && (currentTag.isLifted === true) !== isLifted) return false
        // 宿主严格比对（同空或同值，杜绝空值宽容短路）
        if ((currentTag.hostScopeCode ?? '') !== (hostScopeCode ?? '')) return false
        // 若双方均有 codePath，以 codePath 严格等值作为绝对准绳
        if (codePath && currentTag.codePath) {
          return currentTag.codePath === codePath
        }
        const curParent = currentTag.viaParentCode
        return (
          currentTag.parentTagValue === parentTagValue &&
          (!viaParentCode || !curParent || curParent === viaParentCode)
        )
      }
    },
    [isExportMode, selectedTags, currentTag]
  )

  const toggleTagSelection = useCallback(
    (
      dimensionId: number,
      tagValue: string,
      parentTagValue?: string,
      ancestorChain?: string[],
      viaParentCode?: string,
      isLifted?: boolean,
      codePath?: string,
      hostScopeCode?: string
    ) => {
      // 受控 hostScopeCode / codePath 分支消歧：多父受控维度同名叶子隔离，杜绝跨父类联动
      const key = makeTagKey(
        dimensionId,
        tagValue,
        parentTagValue,
        viaParentCode,
        isLifted,
        codePath,
        hostScopeCode
      )

      const isRemoving = selectedTags.has(key)
      const nextSelected = new Set(selectedTags)
      if (isRemoving) {
        nextSelected.delete(key)
      } else {
        nextSelected.add(key)
      }

      const nextStack = isRemoving
        ? selectionStack.filter(k => k !== key)
        : [...selectionStack, key]

      const nextParentMap = new Map(parentTagMap)
      if (isRemoving) {
        nextParentMap.delete(key)
      } else if (ancestorChain) {
        nextParentMap.set(key, ancestorChain)
      } else if (parentTagValue) {
        nextParentMap.set(key, [parentTagValue])
      }

      setSelectedTags(nextSelected)
      setSelectionStack(nextStack)
      setParentTagMap(nextParentMap)

      if (storageKey) {
        try {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(nextSelected))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(nextStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(nextParentMap.entries()))
          )
        } catch {}
      }

      if (onSelectionChangeRef.current) {
        const visibleKeys =
          !showEmptyTags && visibleGroups.length > 0
            ? new Set(getAllKeys(visibleGroups).map(i => i.key))
            : null
        const safeSelected = visibleKeys
          ? new Set(Array.from(nextSelected).filter(k => visibleKeys.has(k)))
          : nextSelected
        onSelectionChangeRef.current(safeSelected, 'toggle', nextParentMap)
      }
    },
    [selectedTags, selectionStack, parentTagMap, storageKey]
  )

  const handleTagClickInternal = useCallback(
    (tag: {
      dimensionId: number
      dimensionName: string
      tagValue: string
      code?: string
      /** 完整物化代码路径 (M-2 修复：单选模式必须透传，FileList 才能执行排他性前缀穿透筛选) */
      codePath?: string
      /** 完整物化展示名路径 (M-2 修复) */
      namePath?: string
      /** 穿透提升跨分支聚合后的全部物化路径集合 (ADR-0034 §4 / M-4) */
      codePaths?: string[]
      isLifted?: boolean
      viaParentCode?: string
      level: number
      parentTagValue?: string
      ancestorChain?: string[]
      hostScopeCode?: string
    }) => {
      const effectiveViaParent = tag.viaParentCode
      if (isExportMode) {
        toggleTagSelection(
          tag.dimensionId,
          tag.tagValue,
          tag.parentTagValue,
          tag.ancestorChain,
          effectiveViaParent,
          tag.isLifted === true,
          tag.codePath,
          tag.hostScopeCode
        )
      } else {
        const newTag: SelectedTag = {
          dimensionId: tag.dimensionId,
          dimensionName: tag.dimensionName,
          tagValue: tag.tagValue,
          code: tag.code,
          codePath: tag.codePath,
          namePath: tag.namePath,
          codePaths: tag.codePaths,
          isLifted: tag.isLifted === true,
          viaParentCode: effectiveViaParent,
          level: tag.level,
          parentTagValue: tag.parentTagValue,
          ancestorChain: tag.ancestorChain,
          hostScopeCode: tag.hostScopeCode
        }

        setCurrentTag(prev => {
          const prevViaParent = prev ? prev.viaParentCode : undefined
          const isSame =
            prev !== null &&
            prev.dimensionId === tag.dimensionId &&
            prev.tagValue === tag.tagValue &&
            prev.parentTagValue === tag.parentTagValue &&
            prevViaParent === effectiveViaParent &&
            (prev.codePath ?? '') === (tag.codePath ?? '') &&
            (prev.hostScopeCode ?? '') === (tag.hostScopeCode ?? '') &&
            (prev.isLifted === true) === (tag.isLifted === true)

          return isSame ? null : newTag
        })

        if (onTagClickRef.current) {
          onTagClickRef.current(newTag)
        }
      }
    },
    [isExportMode, toggleTagSelection]
  )

  const handleVisibleAndHiddenTags = useCallback(
    (group: DimensionGroup, childTags?: Map<string, DimensionTreeNode[]>) => {
      return getVisibleAndHiddenTags(group, showEmptyTags, panDimensionIds, childTags)
    },
    [showEmptyTags, panDimensionIds]
  )

  // 3. 递归构建维度树（严格过滤在当前 showEmptyTags 模式下无有效子标签的根级组，且响应 maxScaleDepth 刻度穿透提升）
  const visibleGroups = useMemo(() => {
    const rawTree = buildDimensionTree(
      dimensionGroups,
      null,
      null,
      0,
      maxScaleDepth,
      pathCountMap,
      !showEmptyTags
    )
    return rawTree.filter(group => {
      const { tagsToShow } = handleVisibleAndHiddenTags(group, group.childTags)
      return tagsToShow && tagsToShow.length > 0
    })
  }, [dimensionGroups, handleVisibleAndHiddenTags, maxScaleDepth, pathCountMap, showEmptyTags])

  // 4. 单一收口的自愈与合法性同步管道（响应 maxScaleDepth 投影伸缩，遵循全覆盖不变式与物理死标签自愈）
  useEffect(() => {
    // 初次挂载守卫：跳过空树自愈，防止 localStorage 恢复的选中态被空树清除 (B-2 修复)
    if (!isInitializedRef.current) {
      if (visibleGroups.length === 0) {
        return
      }
      isInitializedRef.current = true
    }

    if (selectedTags.size === 0) return

    const result = migrateTagKeysAcrossScale({
      prevSelected: selectedTags,
      prevStack: selectionStack,
      prevParentMap: parentTagMap,
      currentVisibleGroups: visibleGroups,
      masterDimensionGroups: dimensionGroups
    })

    let finalSelected = result.migratedSelected
    let finalStack = result.migratedStack
    let finalParentMap = result.migratedParentMap
    let hasChanged = result.hasChanged

    // 幽灵标签拦截：当 showEmptyTags 为 false 时，剔除在当前可见树中完全不可见的空标签
    // 严防历史 localStorage 残留（如当前无文件的 "英文" 节点）污染交集查询与导出预览；
    // 传入 includeOverflowBucketChildren = true 以保留「更多标签 (N)」折叠桶内真实长尾标签的选中态
    if (!showEmptyTags && visibleGroups.length > 0) {
      const visibleKeys = new Set(
        getAllKeys(visibleGroups, undefined, [], undefined, true).map(i => i.key)
      )
      const prunedSelected = new Set<string>()
      const prunedStack: string[] = []
      const prunedParentMap = new Map<string, string[]>()

      for (const k of finalSelected) {
        if (visibleKeys.has(k)) {
          prunedSelected.add(k)
        } else {
          hasChanged = true
        }
      }
      for (const k of finalStack) {
        if (visibleKeys.has(k)) {
          prunedStack.push(k)
        }
      }
      for (const [k, v] of finalParentMap) {
        if (visibleKeys.has(k)) {
          prunedParentMap.set(k, v)
        }
      }

      finalSelected = prunedSelected
      finalStack = prunedStack
      finalParentMap = prunedParentMap
    }

    if (hasChanged) {
      setSelectedTags(finalSelected)
      setSelectionStack(finalStack)
      setParentTagMap(finalParentMap)

      if (storageKey) {
        try {
          localStorage.setItem(
            `${storageKey}_selectedTags`,
            JSON.stringify(Array.from(finalSelected))
          )
          localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(finalStack))
          localStorage.setItem(
            `${storageKey}_parentTagMap`,
            JSON.stringify(Array.from(finalParentMap.entries()))
          )
        } catch {}
      }

      if (onSelectionChangeRef.current && isExportMode) {
        onSelectionChangeRef.current(finalSelected, 'toggle', finalParentMap)
      }
    }
  }, [visibleGroups, dimensionGroups, maxScaleDepth, isExportMode, storageKey, showEmptyTags])

  const handleSelectAll = useCallback(() => {
    const allItems = getAllKeys(visibleGroups, undefined, [], collapsedDimensionGroups)
    const newSelected = new Set<string>()
    const newStack: string[] = []
    const newParentTagMap = new Map<string, string[]>()

    allItems.forEach(item => {
      newSelected.add(item.key)
      newStack.push(item.key)
      if (item.ancestorChain) {
        newParentTagMap.set(item.key, item.ancestorChain)
      }
    })

    setSelectedTags(newSelected)
    setSelectionStack(newStack)
    setParentTagMap(newParentTagMap)
    setLastInteractedRowId(null)

    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_selectedTags`, JSON.stringify(Array.from(newSelected)))
        localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(newStack))
        localStorage.setItem(
          `${storageKey}_parentTagMap`,
          JSON.stringify(Array.from(newParentTagMap.entries()))
        )
      } catch {}
    }

    if (onSelectionChangeRef.current) {
      onSelectionChangeRef.current(newSelected, 'selectAll', newParentTagMap)
    }
  }, [visibleGroups, storageKey, collapsedDimensionGroups])

  const handleInvertSelection = useCallback(() => {
    const allItems = getAllKeys(visibleGroups, undefined, [], collapsedDimensionGroups)
    const newSelected = new Set<string>()
    const newStack: string[] = []
    const newParentTagMap = new Map<string, string[]>()

    allItems.forEach(item => {
      if (!selectedTags.has(item.key)) {
        newSelected.add(item.key)
        newStack.push(item.key)
        if (item.ancestorChain) {
          newParentTagMap.set(item.key, item.ancestorChain)
        }
      }
    })

    setSelectedTags(newSelected)
    setSelectionStack(newStack)
    setParentTagMap(newParentTagMap)
    setLastInteractedRowId(null)

    if (storageKey) {
      try {
        localStorage.setItem(`${storageKey}_selectedTags`, JSON.stringify(Array.from(newSelected)))
        localStorage.setItem(`${storageKey}_selectionStack`, JSON.stringify(newStack))
        localStorage.setItem(
          `${storageKey}_parentTagMap`,
          JSON.stringify(Array.from(newParentTagMap.entries()))
        )
      } catch {}
    }

    if (onSelectionChangeRef.current) {
      onSelectionChangeRef.current(newSelected, 'invert', newParentTagMap)
    }
  }, [visibleGroups, selectedTags, storageKey, collapsedDimensionGroups])

  // 默认展开 5 级：预计算第 6 级及更深的父标签 key
  const defaultCollapsedTagKeys = useMemo(
    () => collectDefaultCollapsedTagKeys(visibleGroups, handleVisibleAndHiddenTags),
    [visibleGroups, handleVisibleAndHiddenTags]
  )
  // 记录用户手动展开过的节点，避免树/刻度重投影时被默认折叠策略再次收回
  const userExpandedTagKeysRef = useRef<Set<string>>(new Set())
  const [collapsedTags, setCollapsedTags] = useState<Set<string>>(
    () => new Set(defaultCollapsedTagKeys)
  )

  // 树数据或 maxScaleDepth 变化时补齐默认折叠项；用户已手动展开的节点保持展开
  useEffect(() => {
    setCollapsedTags(prev => {
      let changed = false
      const next = new Set(prev)
      defaultCollapsedTagKeys.forEach(key => {
        if (userExpandedTagKeysRef.current.has(key)) {
          if (next.delete(key)) changed = true
        } else if (!next.has(key)) {
          next.add(key)
          changed = true
        }
      })
      return changed ? next : prev
    })
  }, [defaultCollapsedTagKeys])

  // 工作区切换时重置用户展开覆盖记录
  const lastExpansionWorkspaceRef = useRef(workspacePath)
  useEffect(() => {
    if (lastExpansionWorkspaceRef.current !== workspacePath) {
      lastExpansionWorkspaceRef.current = workspacePath
      userExpandedTagKeysRef.current = new Set()
      setCollapsedTags(new Set())
    }
  }, [workspacePath])

  const toggleTagExpand = useCallback((tagValue: string) => {
    setCollapsedTags(prev => {
      const next = new Set(prev)
      if (next.has(tagValue)) {
        next.delete(tagValue)
        userExpandedTagKeysRef.current.add(tagValue)
      } else {
        next.add(tagValue)
        userExpandedTagKeysRef.current.delete(tagValue)
      }
      return next
    })
  }, [])

  const [containerHeight, setContainerHeight] = useState(600)
  const containerRef = useRef<HTMLDivElement>(null)
  const scrollTopRef = useRef(0)
  const scrollRafRef = useRef<number | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const updateHeight = () => {
      const nextHeight = container.clientHeight || 600
      setContainerHeight(prev => (prev === nextHeight ? prev : nextHeight))
    }

    updateHeight()

    // 监听容器尺寸变化（窗口 resize、侧边栏折叠、SplitPane 拖动等）时重新计算虚拟列表高度
    // SplitPane 拖拽期间自动挂起，松手后立即同步，避免横向调宽时反复触发 clientHeight 重排
    return observeElementResize(container, updateHeight)
  }, [])

  const flatRows = useDimensionTreeFlatRows({
    visibleGroups,
    collapsedDimensionGroups,
    collapsedTags,
    isTagSelected,
    handleVisibleAndHiddenTags,
    maxScaleDepth
  })

  // 精准虚拟滚动计算：Header 40px (32px + mb-2 8px), Tag 26px
  const HEADER_HEIGHT = 40
  const TAG_HEIGHT = 26
  const VIRTUAL_THRESHOLD = 150
  // 滞后缓冲策略：上下各过扫 24 行，安全边距 8 行；仅当视口逼近已渲染窗口边缘时才批切换窗口，
  // 避免每滚动 1px 就 setState 重渲染或每滚 1 行就增删 DOM 引发卡顿与 Reflow
  const OVERSCAN_BEFORE = 24
  const OVERSCAN_AFTER = 24
  const SAFE_MARGIN = 8

  const { rowOffsets, totalContentHeight } = useMemo(() => {
    const offsets: number[] = new Array(flatRows.length + 1)
    let currentOffset = 0
    offsets[0] = 0
    for (let i = 0; i < flatRows.length; i++) {
      const h = flatRows[i].type === 'header' ? HEADER_HEIGHT : TAG_HEIGHT
      currentOffset += h
      offsets[i + 1] = currentOffset
    }
    return { rowOffsets: offsets, totalContentHeight: currentOffset }
  }, [flatRows])

  const computeVirtualWindow = useCallback(
    (curScrollTop: number, viewHeight: number, offsets: number[], count: number) => {
      if (count === 0) {
        return { startIndex: 0, endIndex: 0 }
      }
      // 当列表总行数较少 (<= 150 行) 时，全量渲染，零虚拟切片，确保滚动平滑且 100% 杜绝任何白屏或子标签丢损
      if (count <= VIRTUAL_THRESHOLD) {
        return { startIndex: 0, endIndex: count }
      }
      // 关键保护：回滚到顶部（scrollTop <= 5）时绝对强制重置到索引 0
      if (curScrollTop <= 5) {
        const end = Math.min(count, Math.ceil(viewHeight / TAG_HEIGHT) + OVERSCAN_AFTER)
        return { startIndex: 0, endIndex: end }
      }

      // 二分查找第一个 offset + itemHeight > scrollTop 的位置
      let low = 0
      let high = count - 1
      let target = 0
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (offsets[mid + 1] > curScrollTop) {
          target = mid
          high = mid - 1
        } else {
          low = mid + 1
        }
      }

      const start = Math.max(0, target - OVERSCAN_BEFORE)

      // 二分查找视口底部对应索引，加上向下充分过扫缓冲
      const viewBottom = curScrollTop + viewHeight
      let endTarget = count
      low = start
      high = count - 1
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (offsets[mid] >= viewBottom) {
          endTarget = mid
          high = mid - 1
        } else {
          low = mid + 1
        }
      }
      const end = Math.min(count, endTarget + OVERSCAN_AFTER)
      return { startIndex: start, endIndex: end }
    },
    []
  )

  const [windowRange, setWindowRange] = useState<{ startIndex: number; endIndex: number }>(() =>
    computeVirtualWindow(0, containerHeight, rowOffsets, flatRows.length)
  )
  const windowRangeRef = useRef(windowRange)
  windowRangeRef.current = windowRange

  const virtualMetricsRef = useRef({
    rowOffsets,
    count: flatRows.length,
    containerHeight
  })
  virtualMetricsRef.current = {
    rowOffsets,
    count: flatRows.length,
    containerHeight
  }

  // 当数据行数或容器高度变化时，同步对齐虚拟窗口
  useEffect(() => {
    const next = computeVirtualWindow(
      scrollTopRef.current,
      containerHeight,
      rowOffsets,
      flatRows.length
    )
    setWindowRange(prev =>
      prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
    )
  }, [flatRows.length, rowOffsets, containerHeight, computeVirtualWindow])

  // 卸载时清理挂起的 rAF，防内存泄漏与卸载后 setState
  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  const handleScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      scrollTopRef.current = e.currentTarget.scrollTop
      if (virtualMetricsRef.current.count <= VIRTUAL_THRESHOLD) return
      if (scrollRafRef.current !== null) return

      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null
        const {
          rowOffsets: offsets,
          count,
          containerHeight: viewHeight
        } = virtualMetricsRef.current
        if (count <= VIRTUAL_THRESHOLD) return

        const curScrollTop = scrollTopRef.current
        const cur = windowRangeRef.current

        // 安全区判定：视口仍处于已渲染过扫窗口的内部安全边距中时，零 setState / 零 DOM 变更
        const topSafe =
          curScrollTop <= 5
            ? cur.startIndex === 0
            : cur.startIndex === 0 ||
              curScrollTop >= offsets[Math.min(count, cur.startIndex + SAFE_MARGIN)]
        const bottomSafe =
          cur.endIndex >= count ||
          curScrollTop + viewHeight <= offsets[Math.max(0, cur.endIndex - SAFE_MARGIN)]

        if (topSafe && bottomSafe) return

        const next = computeVirtualWindow(curScrollTop, viewHeight, offsets, count)
        setWindowRange(prev =>
          prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
        )
      })
    },
    [computeVirtualWindow]
  )

  const isVirtualized = flatRows.length > VIRTUAL_THRESHOLD
  const startIndex = isVirtualized ? Math.min(windowRange.startIndex, flatRows.length) : 0
  const endIndex = isVirtualized
    ? Math.min(Math.max(windowRange.endIndex, startIndex), flatRows.length)
    : flatRows.length
  // 固定槽位复用池容量（恒大于单次可见窗口行数）：保证窗口滑动时留在视口内的行 key 与 DOM 纹丝不动，
  // 离开视口的旧槽位原地复用给新进入的行，实现滚动过程 0 次 DOM 节点销毁/新建
  const slotPoolSize = Math.max(
    endIndex - startIndex + 4,
    Math.ceil(containerHeight / TAG_HEIGHT) + OVERSCAN_BEFORE + OVERSCAN_AFTER + 8
  )

  const visibleRows = useMemo(() => {
    return flatRows.slice(startIndex, endIndex)
  }, [flatRows, startIndex, endIndex])

  return (
    <div
      data-testid="dimension-tree-sidebar"
      data-render-rev={renderRevRef.current}
      className={cn('flex flex-col h-full bg-[var(--surface-sidebar)]', className)}
    >
      {/* 标签树层级深度刻度滑块 (2~10 刻度与穿透提升，ADR-0034 §4) */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] shrink-0 text-xs text-muted-foreground select-none">
        <div className="flex items-center gap-1 min-w-0">
          <MaterialIcon icon="tune" className="text-xs text-primary" />
          <span className="text-[11px] font-medium text-foreground/80">{t('层级深度')}</span>
          <span
            data-testid="depth-display"
            className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-primary/10 text-primary font-bold"
          >
            {maxScaleDepth}
          </span>
        </div>
        <div className="flex items-center gap-2 flex-1 max-w-[100px] ml-2">
          <input
            data-testid="depth-slider"
            type="range"
            min={2}
            max={10}
            step={1}
            value={maxScaleDepth}
            onChange={e => setMaxScaleDepth(Number(e.target.value))}
            className="w-full h-1 bg-muted-foreground/25 rounded-lg appearance-none cursor-pointer accent-primary"
            title={t('拖动调整标签树显示深度 (2~10 级)')}
          />
        </div>
      </div>

      {showSelectAll && (
        <div className="flex flex-nowrap items-center justify-between gap-1.5 px-3 py-2 border-b border-[var(--surface-band-border)] bg-[var(--surface-panel-header)] shrink-0 min-w-0">
          <div className="flex flex-nowrap items-center gap-1 min-w-0 flex-1">
            <button
              type="button"
              title={t('全选')}
              onClick={() => {
                requestAnimationFrame(() => {
                  handleSelectAll()
                })
              }}
              className="text-[10px] font-bold px-2 py-1 rounded-md bg-primary/10 text-primary hover:bg-primary/20 transition-all duration-200 cursor-pointer active:scale-95 flex items-center gap-0.5 min-w-0 overflow-hidden whitespace-nowrap"
            >
              <MaterialIcon icon="select_all" className="text-xs shrink-0" />
              <span className="truncate">{t('全选')}</span>
            </button>
            <button
              type="button"
              title={t('反选')}
              onClick={() => {
                requestAnimationFrame(() => {
                  handleInvertSelection()
                })
              }}
              className="text-[10px] font-bold px-2 py-1 rounded-md bg-muted-foreground/10 text-muted-foreground hover:bg-muted-foreground/20 transition-all duration-200 cursor-pointer active:scale-95 flex items-center gap-0.5 min-w-0 overflow-hidden whitespace-nowrap"
            >
              <MaterialIcon icon="swap_horiz" className="text-xs shrink-0" />
              <span className="truncate">{t('反选')}</span>
            </button>
          </div>
          <div className="flex flex-nowrap items-center border border-border/50 rounded-md overflow-hidden shrink min-w-0 max-w-[48%]">
            <button
              type="button"
              title={t('并集')}
              onClick={() => handleModeChangeInternal('union')}
              className={cn(
                'text-[9px] font-bold px-1.5 py-1 transition-all duration-200 cursor-pointer min-w-0 truncate whitespace-nowrap',
                unionMode === 'union'
                  ? 'bg-primary/20 text-primary'
                  : 'bg-transparent text-muted-foreground hover:bg-muted/50'
              )}
            >
              {t('并集')}
            </button>
            <button
              type="button"
              title={t('交集')}
              onClick={() => handleModeChangeInternal('intersection')}
              className={cn(
                'text-[9px] font-bold px-1.5 py-1 transition-all duration-200 cursor-pointer min-w-0 truncate whitespace-nowrap',
                unionMode === 'intersection'
                  ? 'bg-primary/20 text-primary'
                  : 'bg-transparent text-muted-foreground hover:bg-muted/50'
              )}
            >
              {t('交集')}
            </button>
          </div>
        </div>
      )}
      <div
        ref={containerRef}
        onScroll={handleScroll}
        style={{ overflowAnchor: 'none' }}
        className="flex-1 overflow-y-auto p-4 custom-scrollbar relative mr-1.5"
      >
        {isVirtualized ? (
          <div style={{ height: `${totalContentHeight}px`, position: 'relative' }}>
            {visibleRows.map((row, idx) => {
              const absIndex = startIndex + idx
              const slotKey = `slot-${absIndex % slotPoolSize}`
              return (
                <DimensionTreeRow
                  key={slotKey}
                  row={row}
                  virtualTop={rowOffsets[absIndex] ?? 0}
                  isExportMode={isExportMode}
                  isRowLoading={Boolean(isFiltering && lastInteractedRowId === row.id)}
                  onTagRowInteract={setLastInteractedRowId}
                  toggleDimensionGroupCollapsed={toggleDimensionGroupCollapsed}
                  toggleTagExpand={toggleTagExpand}
                  toggleTagSelection={toggleTagSelection}
                  handleTagClickInternal={handleTagClickInternal}
                  onClusterContextMenu={handleOpenClusterContextMenu}
                />
              )
            })}
          </div>
        ) : (
          <div>
            {visibleRows.map(row => (
              <DimensionTreeRow
                key={row.id}
                row={row}
                isExportMode={isExportMode}
                isRowLoading={Boolean(isFiltering && lastInteractedRowId === row.id)}
                onTagRowInteract={setLastInteractedRowId}
                toggleDimensionGroupCollapsed={toggleDimensionGroupCollapsed}
                toggleTagExpand={toggleTagExpand}
                toggleTagSelection={toggleTagSelection}
                handleTagClickInternal={handleTagClickInternal}
                onClusterContextMenu={handleOpenClusterContextMenu}
              />
            ))}
          </div>
        )}
      </div>

      {/* Phase 3：自动分组与成员标签右键微调菜单（重命名 / 固定 / 拆分 / 移动标签） */}
      <ClusterContextMenu
        clusterContextMenu={clusterContextMenu}
        isRenamingCluster={isRenamingCluster}
        renameClusterInput={renameClusterInput}
        clusterGroupsInActiveRoot={clusterGroupsInActiveRoot}
        setRenameClusterInput={setRenameClusterInput}
        setIsRenamingCluster={setIsRenamingCluster}
        setClusterContextMenu={setClusterContextMenu}
        applyClusterOverrideAction={applyClusterOverrideAction}
      />
    </div>
  )
}

export const DimensionTreeSidebar = React.memo(DimensionTreeSidebarInner)
DimensionTreeSidebar.displayName = 'DimensionTreeSidebar'


