import React, { useState, useRef, useEffect } from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { TreeView, TreeExpandMode } from '../../../common/TreeView'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { FileTypeIcon, extractFileExtension } from '../../../common/FileTypeIcon'
import { Folder, Edit2, FolderPlus, Plus, Trash2, Check, X } from 'lucide-react'
import { t } from '@app/languages'
import { useVirtualDirectoryStore } from '../../../../stores/virtual-directory-store'
import {
  resolveWorkspaceSwapFileNameDisplay,
  ORGANIZE_TREE_AUTO_COLLAPSE_FILES_THRESHOLD
} from '@firefly/shared'
import { Button } from '../../../ui/button'
import { isUnclassifiedNodeName, isNodeRenameable as checkNodeRenameable } from '../utils/helpers'
import { getDirectoryStructureFingerprint } from '../utils/rescue-helpers'
import { isSameOrganizeFile } from './OrganizeInlinePreviewPane'

export function VDirTree({
  nodes,
  expandMode = 'expand-all',
  onDeleteNode,
  onRenameNode,
  onAddSubdir,
  onMoveNodeOrFile,
  onUnpinFile,
  selectedFile,
  onSelectFile,
  allowEdit = true,
  extraHeaderAction,
  organizeMode,
  highFrequencyTags,
  currentVDirId,
  rescueReasonMap,
  rescuePinnedFileMap
}: {
  nodes: VirtualDirectoryNode[]
  expandMode?: TreeExpandMode
  onDeleteNode?: (nodeKey: string) => void
  onRenameNode?: (nodeKey: string, newName: string) => void
  onAddSubdir?: (parentKey: string, subdirName: string) => void
  onMoveNodeOrFile?: (draggedData: any, targetNodeKey: string) => void
  onUnpinFile?: (file: any) => void
  /** 当前正在预览/选中的文件对象（用于高亮目录树中对应的文件节点） */
  selectedFile?: any | null
  /** 点击目录树中的文件节点回调 */
  onSelectFile?: (file: any) => void
  allowEdit?: boolean
  extraHeaderAction?: React.ReactNode
  organizeMode?: string
  highFrequencyTags?: Set<string>
  currentVDirId?: number
  rescueReasonMap?: Record<string, string>
  rescuePinnedFileMap?: Map<string, string[]>
}) {
  // ─── 行内编辑状态 ─────────────────────────────────────────────────────────────
  const [editingNodeKey, setEditingNodeKey] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')

  // ─── 行内新增节点状态 ─────────────────────────────────────────────────────────
  // addingParentKey 为 '' 代表新建根目录，为 nodeKey 代表在该节点下新建子目录
  const [addingParentKey, setAddingParentKey] = useState<string | null>(null)
  const [addingText, setAddingText] = useState('')

  const inputRef = useRef<HTMLInputElement>(null)

  /**
   * 文件名显示顺序（订阅当前工作区配置）
   */
  const currentWorkspaceConfig = useVirtualDirectoryStore(
    s => s.currentWorkspaceDirectory?.workspace_config
  )
  const swapFileNameDisplay = resolveWorkspaceSwapFileNameDisplay(currentWorkspaceConfig)

  /** 计算目录节点的路径唯一 key */
  const dirKey = (node: any): string => {
    if (node.id) return String(node.id)
    return node.parentKey ? `${node.parentKey}/${node.name}` : node.name
  }

  // 聚焦输入框
  useEffect(() => {
    if (editingNodeKey || addingParentKey !== null) {
      setTimeout(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      }, 50)
    }
  }, [editingNodeKey, addingParentKey])

  const isUnclassifiedNode = (node: any): boolean => {
    if (!node) return false
    return isUnclassifiedNodeName(node.name) || !!node.isUnclassified || !!node.unclassified
  }

  const isNodeRenameable = (node: any): boolean => {
    return checkNodeRenameable(node, { currentVDirId, organizeMode, highFrequencyTags })
  }

  const isHighFreqTagNode = (node: any): boolean => {
    if (!node || node.isFile || node.isAddingPlaceholder || isUnclassifiedNode(node)) return false
    if (!highFrequencyTags) return false
    const name = (node.name || '').trim()
    const nameLower = name.toLowerCase()
    return highFrequencyTags.has(name) || highFrequencyTags.has(nameLower)
  }

  // 触发行内重命名
  const handleStartRename = (node: any, key: string, currentName: string) => {
    if (!isNodeRenameable(node)) return
    setAddingParentKey(null)
    setEditingNodeKey(key)
    setEditingText(currentName)
  }

  // 确认行内重命名
  const handleSaveRename = () => {
    if (editingNodeKey && editingText.trim()) {
      onRenameNode?.(editingNodeKey, editingText.trim())
    }
    setEditingNodeKey(null)
    setEditingText('')
  }

  // ─── 内部受控的展开节点 State ──────────────────────────────────────────────────
  const [internalExpandedKeys, setInternalExpandedKeys] = useState<Set<string>>(new Set())

  // 递归收集所有目录的 Key，用于全局一键展开/折叠
  const getAllDirKeys = React.useCallback((list: any[], parentKey = ''): Set<string> => {
    const keys = new Set<string>()
    const walk = (nodes: any[], pKey = '') => {
      for (const n of nodes || []) {
        if (!n || n.isFile || n.isAddingPlaceholder) continue
        const curKey = n.id
          ? String(n.id)
          : pKey
            ? `${pKey}/${n.name}`
            : n.parentKey
              ? `${n.parentKey}/${n.name}`
              : n.name
        keys.add(curKey)
        if (n.subdirectories && n.subdirectories.length > 0) {
          walk(n.subdirectories, curKey)
        }
      }
    }
    walk(list, parentKey)
    return keys
  }, [])

  // 统计树内总文件数，用于大树首次加载/切方案自动折叠叶子目录
  const countTreeFiles = React.useCallback((list: any[]): number => {
    let total = 0
    const stack = [...(list || [])]
    while (stack.length > 0) {
      const n = stack.pop()
      if (!n || n.isFile || n.isAddingPlaceholder) continue
      if (Array.isArray(n.files)) total += n.files.length
      if (Array.isArray(n.subdirectories)) {
        for (const sub of n.subdirectories) stack.push(sub)
      }
    }
    return total
  }, [])

  // 仅收集非叶子目录（含子目录的目录）Key，供大树 'collapse-leaves' 模式使用
  const getNonLeafDirKeys = React.useCallback((list: any[], parentKey = ''): Set<string> => {
    const keys = new Set<string>()
    const walk = (nodes: any[], pKey = '') => {
      for (const n of nodes || []) {
        if (!n || n.isFile || n.isAddingPlaceholder) continue
        const curKey = n.id
          ? String(n.id)
          : pKey
            ? `${pKey}/${n.name}`
            : n.parentKey
              ? `${n.parentKey}/${n.name}`
              : n.name
        if (n.subdirectories && n.subdirectories.length > 0) {
          keys.add(curKey)
          walk(n.subdirectories, curKey)
        }
      }
    }
    walk(list, parentKey)
    return keys
  }, [])

  const isInitializedRef = useRef(false)
  const prevTreeStructureKeyRef = useRef<string>('')

  // 仅在首次加载或底层树结构整体切换（如重新整理、切换方案）时初始化展开；
  // 树内文件增删/微调/滑块重塑时，严格保留既有展开状态，防止展开的目录自动收起。
  // @pitfall: 大树默认折叠叶子仅在首次初始化或结构切换生效，严禁覆盖用户拖拽展开态 | 禁改后果：微调拖拽后目录自动收起 | 详见 docs/specs/organize-unbounded-batch-pipeline-and-virtualization-spec.md
  useEffect(() => {
    if (!nodes || nodes.length === 0) return

    const currentFingerprint = getDirectoryStructureFingerprint(nodes)
    const isNewStructure = currentFingerprint !== prevTreeStructureKeyRef.current
    prevTreeStructureKeyRef.current = currentFingerprint

    const totalFiles = countTreeFiles(nodes)
    const effectiveMode: TreeExpandMode =
      expandMode === 'expand-all' && totalFiles > ORGANIZE_TREE_AUTO_COLLAPSE_FILES_THRESHOLD
        ? 'collapse-leaves'
        : expandMode

    const allKeys = getAllDirKeys(nodes)
    const initialTargetKeys =
      effectiveMode === 'collapse-leaves'
        ? getNonLeafDirKeys(nodes)
        : effectiveMode === 'expand-all'
          ? allKeys
          : new Set<string>()

    if (!isInitializedRef.current) {
      isInitializedRef.current = true
      if (effectiveMode === 'expand-all' || effectiveMode === 'collapse-leaves') {
        setInternalExpandedKeys(initialTargetKeys)
      }
    } else if (isNewStructure) {
      // 树结构发生新增目录或切换方案时
      setInternalExpandedKeys(prev => {
        let hasOverlap = false
        for (const k of prev) {
          if (allKeys.has(k)) {
            hasOverlap = true
            break
          }
        }
        if (
          !hasOverlap &&
          (effectiveMode === 'expand-all' || effectiveMode === 'collapse-leaves')
        ) {
          return initialTargetKeys
        }
        const next = new Set(prev)
        if (effectiveMode === 'expand-all') {
          for (const k of allKeys) {
            next.add(k)
          }
        }
        return next
      })
    }
  }, [nodes, expandMode, getAllDirKeys, getNonLeafDirKeys, countTreeFiles])

  // 触发行内新增子目录时自动展开父节点及祖先链
  const handleStartAdd = (node: any, parentKey: string) => {
    if (node && isUnclassifiedNode(node)) return
    setEditingNodeKey(null)
    setAddingParentKey(parentKey)
    setAddingText('')

    if (parentKey) {
      setInternalExpandedKeys(prev => {
        const next = new Set(prev)
        const parts = parentKey.split('/')
        let current = ''
        for (const p of parts) {
          current = current ? `${current}/${p}` : p
          next.add(current)
        }
        return next
      })
    }
  }

  // 确认行内新增子目录
  const handleSaveAdd = () => {
    if (addingParentKey !== null && addingText.trim()) {
      onAddSubdir?.(addingParentKey, addingText.trim())
    }
    setAddingParentKey(null)
    setAddingText('')
  }

  // 构造增强的树节点数据（注入行内新建子目录的 placeholder 临时节点）
  const injectAddingPlaceholder = (rawNodes: VirtualDirectoryNode[], parentPath = ''): any[] => {
    let result = (rawNodes || []).map((node: any) => {
      const sanitizedName = node.name ? String(node.name).trim() : ''
      const currentKey = node.id
        ? String(node.id)
        : parentPath
          ? `${parentPath}/${sanitizedName}`
          : sanitizedName

      let updatedSubdirs = node.subdirectories
        ? injectAddingPlaceholder(node.subdirectories, currentKey)
        : []

      // 如果当前节点正是新增子目录的父节点，插入 placeholder
      if (addingParentKey === currentKey) {
        const placeholderNode = {
          name: '',
          isAddingPlaceholder: true,
          parentKey: currentKey,
          subdirectories: [],
          files: [],
          fileCount: 0
        }
        updatedSubdirs = [...updatedSubdirs, placeholderNode]
      }

      return {
        ...node,
        parentKey: parentPath,
        subdirectories: updatedSubdirs
      }
    })

    if (addingParentKey === '' && parentPath === '') {
      result = [
        ...result,
        {
          name: '',
          isAddingPlaceholder: true,
          parentKey: '',
          subdirectories: [],
          files: [],
          fileCount: 0
        }
      ]
    }

    return result
  }

  const displayNodes = injectAddingPlaceholder(nodes)

  /** 统一构造文件节点的 TreeView 唯一 key，确保 getKey 与 selectedKeys 100% 同源 */
  const buildVDirFileKey = (parentKey: string, file: any): string =>
    `file-${parentKey}-${file.fileId ?? file.id ?? file.name}`

  // 根据外部当前选中预览文件，收集目录树中所有匹配文件节点的 key 用于选中态高亮
  const selectedFileKeys = React.useMemo(() => {
    const keys = new Set<string>()
    if (!selectedFile || !Array.isArray(nodes) || nodes.length === 0) return keys

    const walk = (list: any[], parentPath = '') => {
      for (const n of list || []) {
        if (!n) continue
        const curKey = n.id
          ? String(n.id)
          : parentPath
            ? `${parentPath}/${n.name}`
            : String(n.name ?? '')
        if (Array.isArray(n.files)) {
          for (const f of n.files) {
            if (isSameOrganizeFile(f, selectedFile)) {
              keys.add(buildVDirFileKey(curKey, f))
            }
          }
        }
        if (Array.isArray(n.subdirectories) && n.subdirectories.length > 0) {
          walk(n.subdirectories, curKey)
        }
      }
    }
    walk(nodes)
    return keys
  }, [nodes, selectedFile])

  return (
    <div className="h-full flex flex-col relative select-none">
      <div className="p-2 border-b border-border/40 flex items-center justify-between gap-2 bg-muted/20 shrink-0">
        {allowEdit && onAddSubdir ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleStartAdd(null, '')}
            className="h-6 text-[11px] gap-1 text-primary hover:text-primary hover:bg-primary/10 px-2 rounded-md font-bold shrink-0"
          >
            <Plus className="w-3 h-3" />
            {t('新建根目录')}
          </Button>
        ) : (
          <div />
        )}
        <div className="flex items-center gap-1.5 shrink-0">
          {nodes && nodes.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                if (internalExpandedKeys.size > 0) {
                  setInternalExpandedKeys(new Set())
                } else {
                  setInternalExpandedKeys(getAllDirKeys(nodes))
                }
              }}
              className="h-6 text-[11px] text-muted-foreground hover:text-foreground px-2 rounded-md font-medium"
              title={internalExpandedKeys.size > 0 ? t('全部折叠') : t('全部展开')}
            >
              {internalExpandedKeys.size > 0 ? t('全部折叠') : t('全部展开')}
            </Button>
          )}
          {extraHeaderAction}
        </div>
      </div>

      <div className="flex-1 overflow-auto p-1">
        <TreeView<any>
          nodes={displayNodes}
          getChildren={(node: any) => {
            if (node.isAddingPlaceholder) return []
            const subdirs = (node.subdirectories || []).map((sub: any) => ({
              ...sub,
              parentKey: dirKey(node)
            }))
            const parentKey = dirKey(node)

            const seenIds = new Set<string>()
            const uniqueRawFiles = (node.files || []).filter((f: any) => {
              const fid = String(f.fileId || f.id || f.name)
              if (seenIds.has(fid)) return false
              seenIds.add(fid)

              const rawSmartName = f.smartName || ''
              const rawName = f.name || ''

              if (
                (rawSmartName && isUnclassifiedNodeName(rawSmartName)) ||
                (rawName && isUnclassifiedNodeName(rawName)) ||
                f.isUnclassified ||
                f.unclassified
              ) {
                return false
              }
              return true
            })

            const files = uniqueRawFiles.map((f: any) => ({
              ...f,
              isFile: true,
              isPinned: !!f.isPinned,
              _rawName: f.name,
              _rawSmartName: f.smartName,
              name: f.smartName || f.name || '',
              parentKey,
              subdirectories: []
            }))
            return [...subdirs, ...files]
          }}
          getKey={(node: any) => {
            if (node.isAddingPlaceholder) return `adding-${node.parentKey}`
            return node.isFile ? buildVDirFileKey(node.parentKey, node) : dirKey(node)
          }}
          getLabel={(node: any) => {
            const key = dirKey(node)

            // 1. 如果是行内新建占位节点
            if (node.isAddingPlaceholder) {
              return (
                <div
                  className="flex items-center gap-1 text-xs w-full py-0.5"
                  onClick={e => e.stopPropagation()}
                >
                  <input
                    ref={inputRef}
                    type="text"
                    value={addingText}
                    onChange={e => setAddingText(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') handleSaveAdd()
                      if (e.key === 'Escape') setAddingParentKey(null)
                    }}
                    onBlur={handleSaveAdd}
                    placeholder={t('按 Enter 确认创建')}
                    className="h-6 px-1.5 py-0.5 text-xs rounded border border-primary bg-background focus:outline-none focus:ring-1 focus:ring-primary flex-1 min-w-0"
                  />
                  <button
                    onClick={handleSaveAdd}
                    className="p-1 text-primary hover:bg-primary/20 rounded"
                    title={t('确认')}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setAddingParentKey(null)}
                    className="p-1 text-muted-foreground hover:bg-muted rounded"
                    title={t('取消')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            }

            // 2. 如果当前节点处于行内重命名状态
            if (!node.isFile && editingNodeKey === key) {
              return (
                <div
                  className="flex items-center gap-1 text-xs w-full py-0.5"
                  onClick={e => e.stopPropagation()}
                >
                  <input
                    ref={inputRef}
                    type="text"
                    value={editingText}
                    onChange={e => setEditingText(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') handleSaveRename()
                      if (e.key === 'Escape') setEditingNodeKey(null)
                    }}
                    onBlur={handleSaveRename}
                    className="h-6 px-1.5 py-0.5 text-xs rounded border border-primary bg-background focus:outline-none focus:ring-1 focus:ring-primary flex-1 min-w-0"
                  />
                  <button
                    onClick={handleSaveRename}
                    className="p-1 text-primary hover:bg-primary/20 rounded"
                    title={t('保存')}
                  >
                    <Check className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setEditingNodeKey(null)}
                    className="p-1 text-muted-foreground hover:bg-muted rounded"
                    title={t('取消')}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )
            }

            // 3. 常规节点展示
            if (node.isFile) {
              const displayName = swapFileNameDisplay
                ? node._rawName || node._rawSmartName || ''
                : node._rawSmartName || node._rawName || ''
              const rescueFileId = String(node.fileId ?? node.id ?? '')
              const rescueReason = rescueFileId ? rescueReasonMap?.[rescueFileId] : undefined
              // 当传入 rescuePinnedFileMap 时以其为徽标唯一事实源，避免用户手动拖拽/删目录后残留旧 reason 徽标
              const isRescued = rescuePinnedFileMap
                ? Boolean(rescueFileId && rescuePinnedFileMap.has(rescueFileId))
                : Boolean(rescueReason)
              return (
                <div
                  className="flex items-center gap-1.5 min-w-0 flex-1"
                  title={
                    (isRescued && rescueReason) ||
                    t('支持将其他文件拖放到此文件旁边，共同归入该目录')
                  }
                >
                  <span className="truncate">{displayName}</span>
                  {isRescued && (
                    <span
                      className="text-xs px-1.5 py-0.2 rounded bg-primary/10 text-primary border border-primary/20 shrink-0 select-none"
                      title={rescueReason || t('AI 找补')}
                    >
                      {t('AI 找补')}
                    </span>
                  )}
                  {node.isPinned && (
                    <span
                      className="cursor-pointer text-xs hover:scale-125 transition-transform text-primary shrink-0 select-none ml-1"
                      title={t('用户手动锁定归类，点击可解锁交还 AI 自动整理')}
                      onClick={e => {
                        e.stopPropagation()
                        onUnpinFile?.(node)
                      }}
                    >
                      📌
                    </span>
                  )}
                </div>
              )
            }

            const isUnclassified = isUnclassifiedNode(node)
            const isHighFreq = isHighFreqTagNode(node)
            const fileCount = typeof node.fileCount === 'number' ? node.fileCount : 0
            const batchNewCount =
              typeof node.batchNewCount === 'number' ? node.batchNewCount : 0
            return (
              <div
                className="flex items-center gap-1.5 min-w-0"
                title={isUnclassified ? t('待分类文件汇总目录') : isHighFreq ? t('高频标签') : ''}
              >
                <span
                  className={cn(
                    'truncate font-medium transition-colors',
                    isUnclassified && 'text-amber-600 dark:text-amber-400 font-bold',
                    isHighFreq &&
                      !isUnclassified &&
                      'text-emerald-600 dark:text-emerald-400 font-medium'
                  )}
                >
                  {String(node.name || '').trim() || t('其他')}
                </span>
                {isUnclassified && (
                  <span className="text-xs px-1.5 py-0.2 rounded bg-amber-500/15 text-amber-600 dark:text-amber-400 font-semibold shrink-0 border border-amber-500/25">
                    {t('待分类')}
                  </span>
                )}
                {fileCount > 0 && (
                  <span
                    className={cn(
                      'text-[11px] leading-none px-1.5 py-0.5 rounded-full shrink-0 tabular-nums font-normal',
                      isUnclassified
                        ? 'bg-amber-500/10 text-amber-600/90 dark:text-amber-400/90 font-medium'
                        : 'bg-muted text-muted-foreground'
                    )}
                  >
                    {fileCount} {t('个文件')}
                  </span>
                )}
                {!isUnclassified && batchNewCount > 0 && (
                  <span
                    className="text-[11px] leading-none px-1.5 py-0.5 rounded-full shrink-0 tabular-nums font-medium bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/25"
                    title={t('本次新增 {count} 个文件', { count: batchNewCount })}
                  >
                    +{batchNewCount}
                  </span>
                )}
              </div>
            )
          }}
          expandMode={expandMode}
          expandedKeys={internalExpandedKeys}
          onExpandedChange={(keys: Set<string>) => setInternalExpandedKeys(keys)}
          selectedKeys={selectedFileKeys}
          onSelect={(_key: string, node: any) => {
            if (node?.isFile && onSelectFile) {
              onSelectFile(node)
            }
          }}
          renderNodeIcon={(node: any) =>
            node.isFile ? (
              <FileTypeIcon
                path={node.originalPath || node.path}
                extension={extractFileExtension(
                  node.originalPath || node.path || node._rawName || node.name
                )}
                className="w-4 h-4 object-contain flex-shrink-0"
                fallbackClassName="text-[14px] text-muted-foreground/60"
              />
            ) : isUnclassifiedNode(node) ? (
              <Folder className="w-4 h-4 text-amber-500 fill-amber-500/30 dark:text-amber-400 dark:fill-amber-400/30 flex-shrink-0" />
            ) : isHighFreqTagNode(node) ? (
              <Folder className="w-4 h-4 text-emerald-500 fill-emerald-500/20 dark:text-emerald-400 dark:fill-emerald-400/20 flex-shrink-0" />
            ) : (
              <Folder className="w-4 h-4 text-primary fill-primary/20 flex-shrink-0" />
            )
          }
          renderNodeMeta={(node: any) =>
            !node.isFile &&
            !node.isAddingPlaceholder &&
            !isUnclassifiedNode(node) &&
            Array.isArray(node.topReasons) &&
            node.topReasons.length > 0 ? (
              <span
                className="text-xs text-muted-foreground/80 truncate max-w-[180px] inline-block align-middle"
                title={t('共同特征：{tags}', { tags: node.topReasons.join('、') })}
              >
                {t('共同特征：{tags}', { tags: node.topReasons.slice(0, 3).join('、') })}
              </span>
            ) : null
          }
          renderNodeExtra={
            allowEdit
              ? (node: any) => {
                  if (node.isFile || node.isAddingPlaceholder || isUnclassifiedNode(node))
                    return null
                  const key = dirKey(node)
                  if (editingNodeKey === key) return null

                  return (
                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity ml-auto select-none">
                      {onAddSubdir && (
                        <a
                          className="w-5 h-5 rounded hover:bg-primary/20 text-muted-foreground hover:text-primary flex items-center justify-center text-[12px] transition-colors"
                          onClick={e => {
                            e.stopPropagation()
                            handleStartAdd(node, key)
                          }}
                          title={t('插入子目录')}
                        >
                          <FolderPlus className="w-3 h-3" />
                        </a>
                      )}
                      {onRenameNode && isNodeRenameable(node) && (
                        <a
                          className="w-5 h-5 rounded hover:bg-primary/20 text-muted-foreground hover:text-primary flex items-center justify-center text-[12px] transition-colors"
                          onClick={e => {
                            e.stopPropagation()
                            handleStartRename(node, key, node.name)
                          }}
                          title={t('重命名目录')}
                        >
                          <Edit2 className="w-3 h-3" />
                        </a>
                      )}
                      {onDeleteNode && (
                        <a
                          className="w-5 h-5 rounded hover:bg-destructive/20 text-muted-foreground hover:text-destructive flex items-center justify-center text-[12px] transition-colors"
                          onClick={e => {
                            e.stopPropagation()
                            onDeleteNode(key)
                          }}
                          title={t('删除目录')}
                        >
                          <Trash2 className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  )
                }
              : undefined
          }
          canDrag={(node: any) => {
            if (node.isAddingPlaceholder || isUnclassifiedNode(node)) return false
            return allowEdit
          }}
          canDrop={(targetNode: any) => {
            if (targetNode.isAddingPlaceholder || isUnclassifiedNode(targetNode)) return false
            // 支持拖动到同级文件旁边，共同归入该文件所在的父目录
            if (targetNode.isFile) {
              return allowEdit && !!targetNode.parentKey
            }
            return allowEdit
          }}
          onDragStart={(node: any, event: React.DragEvent) => {
            const key = dirKey(node)
            const data = node.isFile
              ? { type: 'file', file: node, sourceNodeKey: node.parentKey }
              : { type: 'dir', nodeKey: key, name: node.name }
            event.dataTransfer.setData('application/json', JSON.stringify(data))
            event.dataTransfer.effectAllowed = 'move'
          }}
          onDrop={(targetNode: any, event: React.DragEvent) => {
            // 若拖放到文件上，则以该文件的父目录作为归类目标路径
            const targetKey = targetNode.isFile ? targetNode.parentKey : dirKey(targetNode)
            if (!targetKey) return

            // 保持并确保目标目录及其所有祖先目录处于展开状态，绝不自动收起
            setInternalExpandedKeys(prev => {
              const next = new Set(prev)
              const parts = targetKey.split('/')
              let cur = ''
              for (const p of parts) {
                cur = cur ? `${cur}/${p}` : p
                next.add(cur)
              }
              return next
            })
            try {
              const json = event.dataTransfer.getData('application/json')
              if (json) {
                const data = JSON.parse(json)
                // 拖拽文件到自身时忽略，避免冗余重排
                if (data.type === 'file' && targetNode.isFile) {
                  const draggedFileId = data.file?.id ?? data.file?.fileId
                  const targetFileId = targetNode.id ?? targetNode.fileId
                  if (
                    draggedFileId != null &&
                    targetFileId != null &&
                    String(draggedFileId) === String(targetFileId)
                  ) {
                    return
                  }
                }
                onMoveNodeOrFile?.(data, targetKey)
              }
            } catch (e) {
              // Ignore invalid JSON
            }
          }}
          virtualized={true}
          rowHeight={32}
          className="h-full"
        />
      </div>
    </div>
  )
}
