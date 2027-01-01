import React, {
  useState,
  useEffect,
  useMemo,
  useDeferredValue,
  forwardRef,
  useImperativeHandle
} from 'react'
import { VirtualDirectoryNode } from '@firefly/types'
import { MaterialIcon, cn } from '../../../../lib/utils'
import { Button } from '../../../ui/button'
import { Input } from '../../../ui/input'
import { Textarea } from '../../../ui/textarea'
import { toast } from '../../../common/Toast'
import { t } from '@app/languages'
import { useI18nParagraph } from '../../../../hooks/useI18nParagraph'
import {
  EXTERNAL_AI_PASTE_GUARD_TOAST_DURATION_MS,
  EXTERNAL_AI_PASTE_GUARD_TOAST_ID,
  isPastedExternalAiPrompt
} from '../../../../lib/external-ai-prompt-guard'
import {
  extractVirtualDirName,
  isUnclassifiedNodeName,
  parseStrategyToTree,
  sanitizeDirectoryName
} from '../utils/helpers'

export interface CustomTreeViewHandle {
  /** 命令式触发提交（供面包屑栏「下一步」按钮调用） */
  submit: () => void
}

interface CustomTreeViewProps {
  initialName?: string
  initialStrategy?: string
  workspaceDirectoryPath?: string
  isExternalAi?: boolean
  /** 外部 AI 引导页第 1 步生成的提示词快照集合，用于识别用户误将第 1 步提示词直接粘贴到此处 */
  knownExternalPrompts?: readonly string[]
  /** 检测到用户误贴第 1 步提示词时的回调（切回外部 AI 引导页并高亮第 2 步） */
  onPastedPromptDetected?: () => void
  onBack: () => void
  onSubmit: (name: string, strategy: string, tree: VirtualDirectoryNode[]) => void
  /** 上报「下一步」按钮可用态，驱动面包屑栏按钮禁用 */
  onCanSubmitChange?: (canSubmit: boolean) => void
  /** 嵌入外部 AI 4 步向导第 4 步时隐藏外层页眉与外边距 */
  embedded?: boolean
}

/** 递归统计目录树中总目录数量 */
function countDirectories(nodes: VirtualDirectoryNode[]): number {
  let count = 0
  for (const node of nodes) {
    count++
    if (node.subdirectories && node.subdirectories.length > 0) {
      count += countDirectories(node.subdirectories)
    }
  }
  return count
}

/** 树形预览节点单项 */
function TreePreviewItem({ node, depth = 0 }: { node: VirtualDirectoryNode; depth?: number }) {
  const hasChildren = Boolean(node.subdirectories && node.subdirectories.length > 0)

  return (
    <div className="select-none">
      <div
        className={cn(
          'flex items-center gap-2 py-1 px-2 rounded-lg text-xs font-medium transition-colors hover:bg-muted/40 group',
          depth === 0
            ? 'text-foreground font-semibold'
            : 'text-muted-foreground hover:text-foreground'
        )}
      >
        <MaterialIcon
          icon={hasChildren ? 'folder_open' : 'folder'}
          className={cn(
            'text-[15px] shrink-0 transition-colors',
            depth === 0 ? 'text-primary' : 'text-primary/70 group-hover:text-primary'
          )}
        />
        <span className="truncate">
          {isUnclassifiedNodeName(node.name) ? t('未归类') : node.name}
        </span>
        {hasChildren && (
          <span className="text-[10px] text-muted-foreground/60 ml-auto font-mono">
            {node.subdirectories.length}
          </span>
        )}
      </div>

      {hasChildren && (
        <div className="border-l border-border/40 ml-4">
          {node.subdirectories.map((child, idx) => (
            <TreePreviewItem key={`${child.name}-${idx}`} node={child} depth={depth + 1} />
          ))}
        </div>
      )}
    </div>
  )
}

const DRAFT_NAME_KEY_PREFIX = 'organize_custom_name_'
const DRAFT_STRATEGY_KEY_PREFIX = 'organize_custom_strategy_'

const getDraftName = (workspacePath?: string) => {
  if (!workspacePath) return ''
  try {
    return localStorage.getItem(`${DRAFT_NAME_KEY_PREFIX}${workspacePath}`) || ''
  } catch {
    return ''
  }
}

/** 判定历史缓存的策略文本是否已损坏（无列表标记且全部退化为未归类节点） */
function isCorruptedAllUnclassifiedDraft(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || /^[\s]*[-*│├└|]/m.test(trimmed)) return false
  const tree = parseStrategyToTree(trimmed)
  if (!tree || tree.length === 0) return false
  const allUnclassified = (nodes: VirtualDirectoryNode[]): boolean =>
    nodes.every(
      n =>
        isUnclassifiedNodeName(n.name) &&
        (!n.subdirectories || n.subdirectories.length === 0 || allUnclassified(n.subdirectories))
    )
  return allUnclassified(tree)
}

const getDraftStrategy = (workspacePath?: string) => {
  if (!workspacePath) return ''
  try {
    const raw = localStorage.getItem(`${DRAFT_STRATEGY_KEY_PREFIX}${workspacePath}`) || ''
    if (raw && isCorruptedAllUnclassifiedDraft(raw)) {
      localStorage.removeItem(`${DRAFT_STRATEGY_KEY_PREFIX}${workspacePath}`)
      return ''
    }
    return raw
  } catch {
    return ''
  }
}

const saveDraft = (workspacePath?: string, name?: string, strategy?: string) => {
  if (!workspacePath) return
  try {
    if (name !== undefined) {
      localStorage.setItem(`${DRAFT_NAME_KEY_PREFIX}${workspacePath}`, name)
    }
    if (strategy !== undefined) {
      localStorage.setItem(`${DRAFT_STRATEGY_KEY_PREFIX}${workspacePath}`, strategy)
    }
  } catch {}
}

const clearDraft = (workspacePath?: string) => {
  if (!workspacePath) return
  try {
    localStorage.removeItem(`${DRAFT_NAME_KEY_PREFIX}${workspacePath}`)
    localStorage.removeItem(`${DRAFT_STRATEGY_KEY_PREFIX}${workspacePath}`)
  } catch {}
}

export const CustomTreeView = forwardRef<CustomTreeViewHandle, CustomTreeViewProps>(
  (
    {
      initialName = '',
      initialStrategy = '',
      workspaceDirectoryPath,
      isExternalAi = false,
      knownExternalPrompts,
      onPastedPromptDetected,
      onBack,
      onSubmit,
      onCanSubmitChange,
      embedded = false
    },
    ref
  ) => {
    const defaultStrategy = (useI18nParagraph('organize-office-strategy') || '').trim()
    const externalAiPlaceholder = (
      useI18nParagraph('custom-tree-external-ai-placeholder') || ''
    ).trim()
    const manualPlaceholder = (useI18nParagraph('custom-tree-manual-placeholder') || '').trim()
    const defaultFallbackName = workspaceDirectoryPath
      ? `${
          workspaceDirectoryPath
            .replace(/[/\\]$/, '')
            .split(/[/\\]/)
            .pop() || ''
        } ${t('整理方案')}`
      : t('自定义整理方案')

    const [name, setName] = useState(() => {
      if (initialName) return initialName
      if (!isExternalAi && workspaceDirectoryPath) {
        const cached = getDraftName(workspaceDirectoryPath)
        if (cached) return cached
      }
      return ''
    })
    const [strategy, setStrategy] = useState(() => {
      if (initialStrategy) return initialStrategy
      if (isExternalAi) return ''
      if (workspaceDirectoryPath) {
        const cached = getDraftStrategy(workspaceDirectoryPath)
        if (cached) return cached
      }
      return defaultStrategy
    })

    // 若默认办公策略段落异步加载完成且当前尚未填写策略，自动回填
    useEffect(() => {
      if (!isExternalAi && !initialStrategy && !strategy && defaultStrategy) {
        const cached = workspaceDirectoryPath ? getDraftStrategy(workspaceDirectoryPath) : ''
        if (!cached) {
          setStrategy(defaultStrategy)
        }
      }
    }, [defaultStrategy, isExternalAi, initialStrategy, strategy, workspaceDirectoryPath])
    const [isDirty, setIsDirty] = useState(() => {
      if (initialStrategy) return true
      if (!isExternalAi && workspaceDirectoryPath) {
        const cached = getDraftStrategy(workspaceDirectoryPath)
        if (cached && cached !== defaultStrategy) return true
      }
      return false
    })

    // 当为外部 AI 导入初次进入且有初始策略时，自动解析首行
    useEffect(() => {
      if (initialStrategy) {
        const { name: extractedName, cleanStrategy } = extractVirtualDirName(initialStrategy)
        if (extractedName && !initialName) {
          setName(extractedName)
        }
        setStrategy(cleanStrategy || initialStrategy)
        setIsDirty(true)
      }
    }, [initialStrategy, initialName])

    const handleNameChange = (val: string) => {
      setName(val)
      if (!isExternalAi && workspaceDirectoryPath) {
        saveDraft(workspaceDirectoryPath, val, undefined)
      }
    }

    const handleExternalPromptMismatch = () => {
      toast.warning(
        t(
          '检测到你粘贴的是第 1 步提示词，请先在第 2 步选择一个外部 AI 按钮打开外部链接，发送后再粘贴回复'
        ),
        EXTERNAL_AI_PASTE_GUARD_TOAST_DURATION_MS,
        EXTERNAL_AI_PASTE_GUARD_TOAST_ID
      )
      onPastedPromptDetected?.()
    }

    const handleStrategyPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!isExternalAi || !knownExternalPrompts?.length) return
      const pastedText = e.clipboardData?.getData('text') || ''
      if (isPastedExternalAiPrompt(pastedText, knownExternalPrompts)) {
        e.preventDefault()
        handleExternalPromptMismatch()
      }
    }

    // 处理文本输入并自动提取首行虚拟目录名
    const handleStrategyChange = (newVal: string) => {
      if (
        isExternalAi &&
        knownExternalPrompts?.length &&
        isPastedExternalAiPrompt(newVal, knownExternalPrompts)
      ) {
        handleExternalPromptMismatch()
        return
      }
      setIsDirty(true)
      const { name: extractedName, cleanStrategy } = extractVirtualDirName(newVal)
      if (extractedName) {
        setName(extractedName)
        setStrategy(cleanStrategy)
        if (!isExternalAi && workspaceDirectoryPath) {
          saveDraft(workspaceDirectoryPath, extractedName, cleanStrategy)
        }
      } else {
        setStrategy(newVal)
        if (!isExternalAi && workspaceDirectoryPath) {
          saveDraft(workspaceDirectoryPath, undefined, newVal)
        }
      }
    }

    // 使用 React 18 useDeferredValue 进行轻量防抖解析，防大文本输入卡顿
    const deferredStrategy = useDeferredValue(strategy)

    const parsedTree = useMemo(() => {
      const rawText = isExternalAi
        ? deferredStrategy.trim()
        : isDirty
          ? deferredStrategy.trim()
          : defaultStrategy.trim()

      if (!rawText) return []
      try {
        const tree = parseStrategyToTree(rawText, name.trim())
        return Array.isArray(tree) ? tree : []
      } catch {
        return []
      }
    }, [deferredStrategy, isExternalAi, isDirty, name, defaultStrategy])

    const dirCount = useMemo(() => countDirectories(parsedTree), [parsedTree])
    const canSubmit = parsedTree.length > 0

    // 向父级上报「下一步」可用态（面包屑栏按钮禁用态由此驱动）
    useEffect(() => {
      onCanSubmitChange?.(canSubmit)
    }, [canSubmit, onCanSubmitChange])

    const handleResetSample = () => {
      setName(initialName || defaultFallbackName)
      setStrategy(defaultStrategy)
      setIsDirty(false)
      if (!isExternalAi && workspaceDirectoryPath) {
        clearDraft(workspaceDirectoryPath)
      }
    }

    const handleClear = () => {
      setName('')
      setStrategy('')
      setIsDirty(true)
      if (!isExternalAi && workspaceDirectoryPath) {
        clearDraft(workspaceDirectoryPath)
      }
    }

    const handleSubmit = (e?: React.FormEvent) => {
      if (e) e.preventDefault()
      if (!canSubmit) return

      let finalStrategy = isExternalAi
        ? strategy.trim()
        : isDirty
          ? strategy.trim()
          : defaultStrategy.trim()

      const { name: extractedName, cleanStrategy } = extractVirtualDirName(finalStrategy)
      if (cleanStrategy) {
        finalStrategy = cleanStrategy
      }

      let finalName = name.trim() || extractedName || ''
      if (!finalName) {
        if (parsedTree.length === 1 && parsedTree[0].name) {
          finalName = parsedTree[0].name
        } else if (workspaceDirectoryPath) {
          finalName = defaultFallbackName
        } else {
          finalName = t('自定义整理方案')
        }
      }

      const cleanSafeName = sanitizeDirectoryName(finalName)
      if (!isExternalAi && workspaceDirectoryPath) {
        saveDraft(workspaceDirectoryPath, cleanSafeName, finalStrategy)
      }
      onSubmit(cleanSafeName, finalStrategy, parsedTree)
    }

    // 暴露 submit 句柄：面包屑栏「下一步」按钮命令式触发，命名/草稿保存逻辑仍收敛在视图内
    useImperativeHandle(
      ref,
      () => ({
        submit: () => handleSubmit()
      }),
      // handleSubmit 每次渲染重建，依赖渲染期内状态，此处按渲染快照捕获
      [
        name,
        strategy,
        defaultStrategy,
        isExternalAi,
        isDirty,
        parsedTree,
        workspaceDirectoryPath,
        onSubmit
      ]
    )

    return (
      <div
        className={cn(
          'flex-1 flex flex-col min-h-0 overflow-hidden',
          embedded ? 'h-full bg-transparent' : 'h-full p-6 md:p-8 bg-background'
        )}
      >
        {/* 头部区域（嵌入外部 AI 第 4 步时由外层向导统一提供步骤说明） */}
        {!embedded && (
          <div className="mb-4 shrink-0">
            <div className="min-w-0">
              <h2 className="text-xl md:text-2xl font-black tracking-tight flex items-center gap-2.5 flex-nowrap min-w-0 overflow-hidden">
                <span
                  className={cn(
                    'p-2 rounded-xl shrink-0',
                    isExternalAi
                      ? 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400'
                      : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                  )}
                >
                  <MaterialIcon
                    icon={isExternalAi ? 'travel_explore' : 'account_tree'}
                    className="text-xl"
                  />
                </span>
                <span
                  className="truncate min-w-0 i18n-truncate"
                  title={isExternalAi ? t('导入外部 AI 生成的目录结构') : t('自定义目录树')}
                >
                  {isExternalAi ? t('导入外部 AI 生成的目录结构') : t('自定义目录树')}
                </span>
                <span
                  className={cn(
                    'text-xs font-bold px-2.5 py-0.5 rounded-full border shrink-0 max-w-[40%] truncate i18n-truncate',
                    isExternalAi
                      ? 'bg-cyan-500/10 text-cyan-600 dark:text-cyan-400 border-cyan-500/20'
                      : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                  )}
                  title={isExternalAi ? t('外部AI生成') : t('所见即所得 · 实时解析')}
                >
                  {isExternalAi ? t('外部AI生成') : t('所见即所得 · 实时解析')}
                </span>
              </h2>
              <p
                className="text-xs text-muted-foreground mt-1 truncate i18n-truncate"
                title={
                  isExternalAi
                    ? t(
                        '粘贴外部大模型生成的 Markdown 目录树，右侧将实时解析；首行支持附带【虚拟目录名称：xxxx】自动识别'
                      )
                    : t('自由书写或粘贴 Markdown 格式目录树，右侧将实时解析预览，满意后进入微调')
                }
              >
                {isExternalAi
                  ? t(
                      '粘贴外部大模型生成的 Markdown 目录树，右侧将实时解析；首行支持附带【虚拟目录名称：xxxx】自动识别'
                    )
                  : t('自由书写或粘贴 Markdown 格式目录树，右侧将实时解析预览，满意后进入微调')}
              </p>
            </div>
          </div>
        )}

        {/* 主体左右双栏（自适应） */}
        <div className="flex-1 min-h-0 flex flex-col lg:flex-row gap-5 overflow-hidden">
          {/* 左栏：输入与配置 (50%) */}
          <div className="flex-1 lg:max-w-[50%] flex flex-col h-full bg-card rounded-2xl border border-border/60 p-5 shadow-xs overflow-hidden">
            <div className="space-y-4 flex-1 flex flex-col min-h-0">
              {/* 虚拟目录名 */}
              <div className="space-y-1.5 shrink-0">
                <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider flex flex-wrap items-center justify-between gap-1">
                  <span className="flex items-center gap-1 i18n-wrap-text">
                    <span>{t('虚拟目录名')}</span>
                    <span className="text-destructive font-bold">*</span>
                  </span>
                  <span className="text-[11px] text-muted-foreground/60 font-normal i18n-wrap-text">
                    {t('将作为最终物理文件夹的名字')}
                  </span>
                </label>
                <Input
                  value={name}
                  onChange={e => handleNameChange(e.target.value)}
                  placeholder={t('例：办公文员视角、行政综合、研发项目')}
                  className="h-10 rounded-xl border-border/60 bg-background/50 focus-visible:ring-primary focus-visible:border-primary placeholder:text-muted-foreground/50 transition-all font-medium text-xs i18n-truncate"
                />
              </div>

              {/* 目录树文本输入 */}
              <div className="space-y-1.5 flex-1 flex flex-col min-h-0">
                <div className="flex flex-wrap items-center justify-between gap-1 shrink-0">
                  <label className="text-xs font-bold text-muted-foreground uppercase tracking-wider flex items-center gap-1.5 i18n-wrap-text">
                    <MaterialIcon icon="edit_note" className="text-sm text-primary" />
                    <span>{t('整理策略与 Markdown 目录树')}</span>
                  </label>

                  <div className="flex items-center gap-2">
                    {!(isExternalAi && embedded) && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={handleResetSample}
                        className="h-7 px-2 text-[11px] text-muted-foreground hover:text-foreground rounded-lg"
                      >
                        <MaterialIcon icon="restart_alt" className="text-xs mr-1" />
                        <span>{t('恢复示例')}</span>
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleClear}
                      className="h-7 px-2 text-[11px] text-muted-foreground hover:text-destructive rounded-lg"
                    >
                      <MaterialIcon icon="clear_all" className="text-xs mr-1" />
                      <span>{t('清空')}</span>
                    </Button>
                  </div>
                </div>

                <div className="flex-1 min-h-0 relative rounded-xl border border-border/60 bg-background/50 overflow-hidden flex flex-col">
                  <Textarea
                    data-testid="custom-tree-strategy-textarea"
                    value={strategy}
                    onPaste={handleStrategyPaste}
                    onChange={e => handleStrategyChange(e.target.value)}
                    placeholder={isExternalAi ? externalAiPlaceholder : manualPlaceholder}
                    className="flex-1 w-full p-3 font-mono text-xs leading-relaxed text-foreground bg-transparent resize-none border-0 focus-visible:ring-0 focus-visible:border-0 custom-scrollbar"
                  />
                </div>

                <p className="text-[11px] text-muted-foreground/75 px-1 shrink-0">
                  {t('支持 Markdown 列表（- 目录名）、制表符/空格层级缩进，以及树形符号（├ └ │）')}
                </p>
              </div>
            </div>
          </div>

          {/* 右栏：实时解析树结构预览 (50%) */}
          <div className="flex-1 lg:max-w-[50%] flex flex-col h-full bg-card rounded-2xl border border-border/60 p-5 shadow-xs overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-3 mb-3 border-b border-border/40 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <MaterialIcon icon="account_tree" className="text-primary text-base shrink-0" />
                <h3 className="text-sm font-bold text-foreground i18n-wrap-text">
                  {t('实时目录树预览')}
                </h3>
                {dirCount > 0 && (
                  <span className="text-[10px] text-primary font-mono bg-primary/10 border border-primary/20 px-2 py-0.5 rounded-full font-bold i18n-expand-fit">
                    {t('共 {count} 个目录', { count: dirCount })}
                  </span>
                )}
              </div>

              <span className="text-[11px] text-muted-foreground/70 i18n-wrap-text">
                {parsedTree.length > 0 ? t('解析就绪，可随时进入微调') : t('等待输入有效目录格式')}
              </span>
            </div>

            <div className="flex-1 min-h-0 relative rounded-xl border border-border/40 bg-muted/20 overflow-y-auto p-3 custom-scrollbar">
              {parsedTree.length > 0 ? (
                <div className="space-y-0.5">
                  {parsedTree.map((node, idx) => (
                    <TreePreviewItem key={`${node.name}-${idx}`} node={node} depth={0} />
                  ))}
                </div>
              ) : (
                <div className="flex-1 h-full flex flex-col items-center justify-center gap-2.5 text-center p-6 text-muted-foreground">
                  <div className="w-12 h-12 rounded-2xl bg-muted/40 border border-border/60 flex items-center justify-center text-muted-foreground/60">
                    <MaterialIcon icon="folder_off" className="text-2xl" />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-xs font-bold text-foreground">
                      {t('暂无解析生成的目录结构')}
                    </h4>
                    <p className="text-[11px] text-muted-foreground max-w-xs leading-relaxed">
                      {t(
                        '请在左侧输入 Markdown 列表格式的目录树结构（如 - 一级目录），右侧将实时渲染树形大纲。'
                      )}
                    </p>
                  </div>
                </div>
              )}
            </div>

            {/* 底部状态条（主操作按钮已统一至面包屑栏右侧） */}
            <div className="pt-4 mt-3 border-t border-border/40 flex items-center shrink-0">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <MaterialIcon
                  icon={canSubmit ? 'check_circle' : 'info'}
                  className={cn('text-sm', canSubmit ? 'text-emerald-500' : 'text-amber-500')}
                />
                <span>
                  {canSubmit ? t('已完成实时语法解析') : t('请输入至少一个有效目录后继续')}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }
)
CustomTreeView.displayName = 'CustomTreeView'
