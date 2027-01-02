import { MaterialIcon, cn } from '../../lib/utils'
import React, { useEffect, useRef, useState, useMemo } from 'react'

import { LatestNewsItem } from '@firefly/types/config-types'
import { PersistentTooltip } from '../common/PersistentTooltip'
import { observeElementResize } from '../common/SplitPane/resize-state'
import { UserAvatarMenu } from '../tier/UserAvatarMenu'
import { WorkspaceDirectory, parseWorkspaceConfig, SettingsCategory } from '@firefly/types'
import { logoIcon, alightLogoIcon } from '../ui/icon'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { useConfigStore } from '../../stores/config-store'
import { useTierStore } from '../../stores/tier-store'
import { useSearchStore } from '../../stores/search-store'
import { useNavigate, useLocation } from 'react-router-dom'
import { useAnalyzedDirectoryStore } from '../../stores/analyzed-directory-store'
import { useSettingsStore } from '../../stores/settings-store'
import { Stepper, Step } from '../common/Stepper'
import { ONBOARDING_BADGES } from '../../constants/onboarding-badges'
import { Button } from '../ui/button'

import { PaymentFlowDialog } from '../tier/PaymentFlowDialog'
import { WechatQRDialog } from '../tier/WechatQRDialog'
import { TelegramQRDialog } from '../tier/TelegramQRDialog'
import { AboutDialog } from '../settings/about-dialog'
import { ResourceContentionBanner } from './ResourceContentionBanner'
import { BodyIndexRebuildingHint } from '../common/BodyIndexRebuildingHint'
import { WorkspacePendingConfigBanner } from './WorkspacePendingConfigBanner'
import { GlobalTTSPlaybackBar } from './GlobalTTSPlaybackBar'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useWorkspaceRuntimeContext } from '../../stores/workspace-runtime-context-store'
import { prefetchWorkspaceSettingsDialog } from '../../lib/workspace-settings-prefetch'
import {
  prefetchPluginCenterOverlay,
  prefetchSystemSettingsDialog
} from '../../lib/plugin-and-system-settings-prefetch'
import { computeLocalEffectiveConfig } from '../../lib/workspace-policy/workspace-ai-client'
import { LayoutActionSlot, LayoutSwitcherButtons, PAGE_IDS, PageId } from './layout-switcher'
import NewsTicker from './header/NewsTicker'
import { subscribeSharedTicker } from './header/header-clock'
import { getDevBuildLabel } from '../common/footer-display-helpers'
import { markFirstAnalyzedAutoJumpDone } from '../../hooks/useFirstAnalyzedAutoJump'
import { getEditionPolicy } from '../../../shared/edition'
import { openExternalLink } from '../../lib/external-link'
import { useAppRegion } from '../../lib/app-region'
import { shouldUseIntlCommunity } from '../../lib/community-audience'

interface DirectoryHeaderProps {
  currentWorkspaceDirectory: WorkspaceDirectory | null
  workspaceDirectories: WorkspaceDirectory[]
  showDirectoryDropdown: boolean
  isRealDirectory: boolean // true for real directory, false for virtual directory
  onToggleDirectoryDropdown: (forceState?: boolean) => void
  onSelectWorkspaceDirectory: (directory: WorkspaceDirectory) => Promise<void>
  onAddWorkspaceDirectory: (type?: 'SPEEDY' | 'PRIVATE') => Promise<void>
  dropdownRef: React.RefObject<HTMLDivElement | null>
  onSearch: (keyword: string) => void // 搜索回调
  exportTooltipVisible?: boolean
  isLoading?: boolean
  layoutPageId?: PageId
}

export const DirectoryHeader: React.FC<DirectoryHeaderProps> = React.memo(
  ({
    currentWorkspaceDirectory,
    workspaceDirectories,
    showDirectoryDropdown,
    isRealDirectory,
    onToggleDirectoryDropdown,
    onSelectWorkspaceDirectory,
    onAddWorkspaceDirectory,
    dropdownRef,
    onSearch,
    exportTooltipVisible = false,
    isLoading = false,
    layoutPageId
  }) => {
    const navigate = useNavigate()
    const location = useLocation()
    const currentPath = location.pathname
    const [isMaximized, setIsMaximized] = useState(false)
    const [isUserMenuOpen, setIsUserMenuOpen] = useState(false)
    // R-20：整店订阅改稳定细粒度 selector，无关 store 字段更新不再触发 Header 重渲染
    const hasNewFiles = useAnalyzedDirectoryStore(s => s.hasNewFiles)
    const setHasNewFiles = useAnalyzedDirectoryStore(s => s.setHasNewFiles)
    const newFilesCount = useAnalyzedDirectoryStore(s => s.newFilesCount)
    const highlightAnalyzedStep = useAnalyzedDirectoryStore(s => s.highlightAnalyzedStep)
    const computed_limits = useTierStore(s => s.computed_limits)
    const [licenseType, setLicenseType] = useState<string | null>(null)

    // 插件中心全局覆盖弹层状态
    const isPluginCenterOpen = usePluginCenterStore(s => s.isOverlayOpen)
    const togglePluginCenter = usePluginCenterStore(s => s.toggleOverlay)

    // 全域搜索状态与输入控制
    const isSearchOverlayOpen = useSearchStore(state => state.isSearchOverlayOpen)
    const globalSearchKeyword = useSearchStore(state => state.globalSearchKeyword)
    const setGlobalSearchKeyword = useSearchStore(state => state.setGlobalSearchKeyword)
    const clearGlobalSearch = useSearchStore(state => state.clearGlobalSearch)
    const searchHistory = useSearchStore(state => state.searchHistory)
    const getSearchSuggestions = useSearchStore(state => state.getSearchSuggestions)
    const addSearchHistory = useSearchStore(state => state.addSearchHistory)
    const removeSearchHistoryByKeyword = useSearchStore(state => state.removeSearchHistoryByKeyword)
    const clearSearchHistory = useSearchStore(state => state.clearSearchHistory)

    const [localSearchInput, setLocalSearchInput] = useState(globalSearchKeyword)
    const [showHistoryPopover, setShowHistoryPopover] = useState(false)
    const [activeSuggestionIndex, setActiveSuggestionIndex] = useState(-1)
    const searchInputRef = useRef<HTMLInputElement | null>(null)
    const searchContainerRef = useRef<HTMLDivElement | null>(null)
    const isComposingRef = useRef(false)

    // 计算当前匹配的搜索历史词（聚焦空输入时返回最近历史，有输入时返回模糊匹配历史）
    const historySuggestions = useMemo(() => {
      return getSearchSuggestions('global', localSearchInput)
    }, [getSearchSuggestions, localSearchInput, searchHistory])

    // 同步外部 globalSearchKeyword 变更（如清空或由其他操作重置）
    useEffect(() => {
      setLocalSearchInput(globalSearchKeyword)
    }, [globalSearchKeyword])

    // 全局快捷键监听 (Ctrl+F / Cmd+F)，带白名单与可见性守卫
    useEffect(() => {
      const handleGlobalKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
          // 可见性守卫：若当前 Header 所在容器隐藏（非活跃 Keep-Alive 页面），忽略该快捷键
          if (
            searchInputRef.current?.closest('.opacity-0') ||
            searchInputRef.current?.offsetParent === null
          ) {
            return
          }
          const activeEl = document.activeElement
          const tagName = activeEl?.tagName
          if (
            tagName === 'INPUT' ||
            tagName === 'TEXTAREA' ||
            activeEl?.closest('.monaco-editor')
          ) {
            return
          }
          e.preventDefault()
          // 规格说明书 §6.1：Ctrl+F 自动先关插件中心再打开搜索
          if (usePluginCenterStore.getState().isOverlayOpen) {
            usePluginCenterStore.getState().closeOverlay()
          }
          searchInputRef.current?.focus()
          searchInputRef.current?.select()
        }
      }
      window.addEventListener('keydown', handleGlobalKeyDown)
      return () => window.removeEventListener('keydown', handleGlobalKeyDown)
    }, [])

    // 订阅语言变化与异步语言包就绪态，避免 ar-EG 等异步语言包加载完成前 useMemo 缓存中文
    const { activeLanguage } = useVoerkaI18n(i18nScope)
    const [i18nReadyVersion, setI18nReadyVersion] = useState(0)
    useEffect(() => {
      let cancelled = false
      if (typeof i18nScope?.ready === 'function') {
        i18nScope.ready(() => {
          if (!cancelled) setI18nReadyVersion(v => v + 1)
        })
      }
      return () => {
        cancelled = true
      }
    }, [activeLanguage])

    // 优先匹配 workspaceDirectories 中最新的目录实体，确保策略保存后即时刷新
    const activeWorkspaceDir = useMemo(() => {
      if (!currentWorkspaceDirectory) return null
      const matched = workspaceDirectories.find(
        d =>
          (currentWorkspaceDirectory.id != null && d.id === currentWorkspaceDirectory.id) ||
          (d.path && currentWorkspaceDirectory.path && d.path === currentWorkspaceDirectory.path)
      )
      return matched || currentWorkspaceDirectory
    }, [currentWorkspaceDirectory, workspaceDirectories])

    // ===== 当前工作目录配置状态（默认参数 | 工作流参数 | 用户自定义配置 三层闭环）=====
    // 运行时快照由 Footer 常驻握手，这里直接读取同一 store，避免重复订阅。
    const runtimeSnapshot = useWorkspaceRuntimeContext(s => s.snapshot)

    // 工作流列表：用于按 id 反查工作流显示名（配置仅持久化 workflowId，名称做多级兜底）
    const [localWorkflowNames, setLocalWorkflowNames] = useState<Record<string, string>>({})
    useEffect(() => {
      const getLocalWorkflows = window.electronAPI?.getLocalWorkflows
      if (typeof getLocalWorkflows !== 'function') {
        // IPC 通道未就绪：名称走配置附加名 / 绑定 ID 兜底，显式记录不静默吞
        console.warn('[DirectoryHeader] 本地工作流列表通道未就绪，工作流名称走兜底显示')
        return
      }
      let isMounted = true
      getLocalWorkflows()
        .then((res: unknown) => {
          const data = (res as { success?: boolean; data?: unknown })?.data
          if (!isMounted || !(res as { success?: boolean })?.success || !Array.isArray(data)) return
          const names: Record<string, string> = {}
          for (const wf of data as Array<{ id?: string; name?: string }>) {
            if (wf?.id && wf?.name) names[wf.id] = wf.name
          }
          setLocalWorkflowNames(names)
        })
        .catch((err: unknown) => {
          // 禁止静默降级：主进程异常显式打印
          console.warn('[DirectoryHeader] 获取本地工作流列表失败:', err)
        })
      return () => {
        isMounted = false
      }
    }, [])

    // 配置状态卡：用 @firefly/shared 权威仲裁结果驱动，杜绝「没改配置却显示自定义」误报。
    // userCustomCount 为「覆盖值与基线不等」的真实自定义项数（等值回退不算），
    // boundWorkflowId 为权威绑定判定，defaultOrigin 区分工作流默认 / 系统默认。
    const configStatus = useMemo(() => {
      if (!activeWorkspaceDir) {
        return {
          bound: false,
          workflowName: '',
          customCount: 0,
          headline: t('未选择工作目录'),
          desc: t('请先在左侧选择或新建一个工作目录。')
        }
      }

      const parsedConfig = parseWorkspaceConfig(activeWorkspaceDir.workspace_config)

      let bound = false
      let workflowId: string | undefined
      let customCount = 0
      let workflowNameFromConfig: string | undefined

      if (parsedConfig.status === 'ready') {
        const summary = computeLocalEffectiveConfig({ parsedConfig, runtimeSnapshot }).summary
        workflowId = summary.boundWorkflowId ?? undefined
        bound = Boolean(workflowId)
        customCount = summary.userCustomCount
        workflowNameFromConfig = (parsedConfig as unknown as { workflowName?: string }).workflowName
      }

      // 名称多级兜底：配置附加名 → 本地工作流列表按 id 反查 → 绑定 ID → 通用占位
      const workflowName = bound
        ? workflowNameFromConfig ||
          (workflowId ? localWorkflowNames[workflowId] : undefined) ||
          workflowId ||
          t('已绑定工作流')
        : ''

      return {
        bound,
        workflowName,
        customCount,
        headline: bound
          ? t('已绑定工作流：{name}', { name: workflowName })
          : t('未绑定工作流，当前为全局默认配置'),
        desc: bound
          ? t('当前文件夹按该工作流设定的分析参数与文件规则整理')
          : t('尚未为这个文件夹指定专属方案')
      }
    }, [activeWorkspaceDir, runtimeSnapshot, localWorkflowNames, activeLanguage, i18nReadyVersion])

    // 消息轮播相关（J-03：轮播索引/下拉/定时器已下沉 NewsTicker 叶节点，
    // 父级仅保留下拉开合镜像供拖拽区 isAnyDropdownOpen 判定）
    const config = useConfigStore(state => state.config)
    const latestNews = (config?.LATEST_NEWS as LatestNewsItem[]) || []
    const [isNewsDropdownOpen, setIsNewsDropdownOpen] = useState(false)
    const headerRef = useRef<HTMLElement | null>(null)
    const hubRowRef = useRef<HTMLDivElement | null>(null)
    const hubRef = useRef<HTMLDivElement | null>(null)
    const stepperWrapperRef = useRef<HTMLDivElement | null>(null)
    const [stepperAvailableWidth, setStepperAvailableWidth] = useState<number | undefined>(
      undefined
    )

    const editionPolicy = getEditionPolicy()
    const hasOrganize = editionPolicy.hasCapability('organize')
    const hasVoiceTts = editionPolicy.hasCapability('voice_tts')
    const hasCloudAccount = editionPolicy.hasCapability('cloud_account')
    const hasPluginCenter = editionPolicy.hasCapability('plugin_center')
    const hasMultiWorkspace = editionPolicy.hasCapability('multi_workspace')
    const hasWorkflowEngine = editionPolicy.hasCapability('workflow_engine')
    const isAlightBrand = !hasOrganize
    const { activeRegion } = useAppRegion()
    const useIntlCommunity = shouldUseIntlCommunity({
      region: activeRegion,
      language: activeLanguage
    })
    const [wechatQrOpen, setWechatQrOpen] = useState(false)
    const [telegramQrOpen, setTelegramQrOpen] = useState(false)
    const [aboutDialogOpen, setAboutDialogOpen] = useState(false)
    // 萤核千寻：顶部轮播固定使用本地预置品牌 Slogan 与实用小贴士，不从网络拉取消息
    const searchFreeTickerItems = useMemo<LatestNewsItem[]>(() => {
      if (hasCloudAccount) return []
      return [
        {
          text: t(
            '萤核千寻 · 免费、纯本地离线的智能搜文件工具，数据不出本机，低配轻薄本也能流畅运行'
          )
        },
        {
          text: t('小贴士：善用文件准入与包含规则，可按路径或后缀精准滤掉不需要扫描的文件')
        },
        {
          text: t('小贴士：搜索框支持按画面内容、文档正文或语义描述查找，记不清文件名也能秒搜定位')
        },
        {
          text: t('小贴士：支持 300+ 文件格式直接预览，搜索视频画面可直接定位到对应时间帧')
        },
        {
          text: t('小贴士：通过左侧标签维度树组合筛选，可快速在海量资料中收敛目标文件')
        },
        {
          text: t(
            '小贴士：首次导入大目录时后台自动建库，分析期间随时可搜已入库文件，闲置自动降载省电'
          )
        },
        {
          text: t('隐私承诺：所有索引与识别均在本地完成，不上传任何文件内容，断网环境同样正常使用')
        }
      ]
    }, [hasCloudAccount, activeLanguage, i18nReadyVersion])
    const ALL_STEPS: Step[] = [
      { key: 'real', label: t('真实目录'), path: '/real-directory', icon: 'folder' },
      {
        key: 'analyzed',
        label: t('已分析'),
        path: '/analyzed-directory',
        icon: 'auto_awesome',
        badgeCount: hasNewFiles ? newFilesCount : 0,
        tooltipId: 'header_analyzed_badge_hint',
        tooltipContent: t('有新分析完成的文件，点击「已分析」查看'),
        tooltipDismissOnTriggerClick: true,
        highlighted: highlightAnalyzedStep
      },
      { key: 'organize', label: t('整理'), path: '/organize', icon: 'auto_fix_high' },
      {
        key: 'virtual',
        label: t('虚拟目录'),
        path: '/virtual-directory',
        icon: 'folder_special'
      },
      {
        key: 'export',
        label: t('导出'),
        path: '/virtual-directory/export',
        icon: 'output',
        ...(exportTooltipVisible
          ? {
              tooltipId: 'header_export_satisfaction_hint',
              tooltipContent: t('对虚拟目录满意，可以选择导出'),
              tooltipVisible: true,
              tooltipPosition: 'bottom' as const
            }
          : {})
      }
    ]
    const STEPS: Step[] = hasOrganize
      ? ALL_STEPS
      : ALL_STEPS.filter(step => step.key === 'real' || step.key === 'analyzed')

    const currentStepPath = useMemo(() => {
      if (currentPath === '/' || currentPath === '/real-directory') return '/real-directory'
      return currentPath
    }, [currentPath])

    useEffect(() => {
      const checkMaximized = async () => {
        if (typeof window.electronAPI?.window?.isMaximized === 'function') {
          const maximized = await window.electronAPI!.window.isMaximized()
          setIsMaximized(maximized)
        }
      }
      const fetchLicenseStatus = async () => {
        if (window.electronAPI?.license?.getStatus) {
          const result = await window.electronAPI.license.getStatus()
          setLicenseType(result.type || null)
        }
      }
      checkMaximized()
      fetchLicenseStatus()
    }, [])

    // 动态监听 Header 高度，实时写回 CSS 变量 --app-header-height，使全局搜索浮层无缝贴合第二排下边缘
    useEffect(() => {
      const headerEl = headerRef.current
      if (!headerEl) return

      const updateWrapState = () => {
        const height = headerEl.offsetHeight
        document.documentElement.style.setProperty('--app-header-height', `${height}px`)
      }

      updateWrapState()
      return observeElementResize(headerEl, updateWrapState)
    }, [])

    // 计算第二排 Hub 中分配给 Stepper 的真实可用宽度（扣除目录选择器、齿轮、分隔线、搜索框最小宽度、
    // 右侧布局切换槽位及全部行/组间距），使 Stepper 在宽度不足时优先隐藏编号与图标，且窗口拉宽时可无滞后回弹恢复
    useEffect(() => {
      const hubRowEl = hubRowRef.current
      const hubEl = hubRef.current
      const stepperWrapperEl = stepperWrapperRef.current
      const searchEl = searchContainerRef.current
      if (!hubRowEl || !hubEl || !stepperWrapperEl || !searchEl) return

      const getHorizontalMargin = (el: HTMLElement) => {
        const style = window.getComputedStyle(el)
        return (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0)
      }

      const updateStepperAvailableWidth = () => {
        const rowWidth = hubRowEl.clientWidth
        if (rowWidth <= 0) return

        const rowStyle = window.getComputedStyle(hubRowEl)
        const rowPadX =
          (parseFloat(rowStyle.paddingLeft) || 0) + (parseFloat(rowStyle.paddingRight) || 0)
        const rowGap = parseFloat(rowStyle.columnGap) || parseFloat(rowStyle.gap) || 0

        const rowChildren = Array.from(hubRowEl.children) as HTMLElement[]
        const rowGapsWidth = Math.max(0, rowChildren.length - 1) * rowGap

        // 统计第二排中除 Hub 外的占用宽度：搜索框按 minWidth 计（跳过 ml-auto 剩余吸收量），其余右侧槽位（如 LayoutActionSlot）计实际宽 + 水平外边距
        let rightSiblingsWidth = 0
        for (const child of rowChildren) {
          if (child === hubEl) continue
          if (child === searchEl) {
            const searchStyle = window.getComputedStyle(searchEl)
            rightSiblingsWidth += parseFloat(searchStyle.minWidth) || 0
          } else {
            rightSiblingsWidth += child.offsetWidth + getHorizontalMargin(child)
          }
        }

        const hubStyle = window.getComputedStyle(hubEl)
        const hubGap = parseFloat(hubStyle.columnGap) || parseFloat(hubStyle.gap) || 0

        let nonStepperWidth = 0
        let siblingCount = 0
        for (const child of Array.from(hubEl.children) as HTMLElement[]) {
          if (child === stepperWrapperEl) continue
          nonStepperWidth += child.offsetWidth + getHorizontalMargin(child)
          siblingCount += 1
        }
        const hubGapsWidth = siblingCount * hubGap

        const wrapperStyle = window.getComputedStyle(stepperWrapperEl)
        const wrapperPadX =
          (parseFloat(wrapperStyle.paddingLeft) || 0) + (parseFloat(wrapperStyle.paddingRight) || 0)

        const available = Math.max(
          0,
          Math.floor(
            rowWidth -
              rowPadX -
              rowGapsWidth -
              rightSiblingsWidth -
              nonStepperWidth -
              hubGapsWidth -
              wrapperPadX
          )
        )
        setStepperAvailableWidth(prev => (prev !== available ? available : prev))
      }

      updateStepperAvailableWidth()
      const cleanups: Array<() => void> = [
        observeElementResize(hubRowEl, updateStepperAvailableWidth)
      ]
      const dirEl = dropdownRef.current
      if (dirEl) {
        cleanups.push(observeElementResize(dirEl, updateStepperAvailableWidth))
      }
      for (const child of Array.from(hubRowEl.children) as HTMLElement[]) {
        if (child !== hubEl && child !== searchEl) {
          cleanups.push(observeElementResize(child, updateStepperAvailableWidth))
        }
      }
      return () => {
        for (const cleanup of cleanups) {
          cleanup()
        }
      }
    }, [
      currentWorkspaceDirectory?.name,
      activeLanguage,
      i18nReadyVersion,
      dropdownRef,
      layoutPageId,
      isSearchOverlayOpen,
      currentPath
    ])

    // 全局点击外部关闭逻辑（第二层保险：处理点击页面主体、侧边栏等非 Header 区域）
    useEffect(() => {
      const handleClickOutside = (event: PointerEvent) => {
        if (
          showDirectoryDropdown &&
          dropdownRef.current &&
          !dropdownRef.current.contains(event.target as Node)
        ) {
          onToggleDirectoryDropdown(false)
        }

        if (
          showHistoryPopover &&
          searchContainerRef.current &&
          !searchContainerRef.current.contains(event.target as Node)
        ) {
          setShowHistoryPopover(false)
          setActiveSuggestionIndex(-1)
        }
      }

      if (showDirectoryDropdown || showHistoryPopover) {
        document.addEventListener('pointerdown', handleClickOutside)
      }

      return () => {
        document.removeEventListener('pointerdown', handleClickOutside)
      }
    }, [showDirectoryDropdown, showHistoryPopover, onToggleDirectoryDropdown, dropdownRef])

    const isEnterprise = licenseType === 'ENTERPRISE'

    // 搜索框动态 Placeholder 候选列表（遵循国际化支持；每次读取时实时调用 t()，避免异步语言包加载前缓存中文）
    const getSearchPlaceholders = () => [
      t('自然语言搜索文件...'),
      t('支持搜索文本、图片、音频、视频...'),
      t('支持拼音和拼音首字母搜索...'),
      t('支持搜索未分析和已分析文件...'),
      t('示例：红色跑车、hongsepaoche、hspc'),
      t('示例：上个月签署的采购合同 pdf'),
      t('示例：带红色印章的发票图片'),
      t('示例：周会录音或产品需求会议纪要'),
      t('示例：去年第四季度财务预算表 xlsx')
    ]

    // J-03：占位符轮播改 ref 直写 DOM（零 React state），订阅模块级共享 3600ms Ticker。
    // 同步响应 activeLanguage 与 i18nReadyVersion，确保异步语言包（如 ar-EG）加载完成后立即刷新 placeholder。
    useEffect(() => {
      let index = 0
      const writePlaceholder = () => {
        const input = searchInputRef.current
        if (!input) return
        if (input.closest('.opacity-0')) return
        const placeholders = getSearchPlaceholders()
        input.placeholder = placeholders[index % placeholders.length]
      }
      writePlaceholder()
      return subscribeSharedTicker(3600, () => {
        index += 1
        writePlaceholder()
      })
    }, [activeLanguage, i18nReadyVersion])

    const handleMinimize = () => {
      window.electronAPI!.window.minimize()
    }

    const handleMaximize = async () => {
      if (typeof window.electronAPI?.window?.maximize === 'function') {
        await window.electronAPI!.window.maximize()
        const maximized = await window.electronAPI!.window.isMaximized()
        setIsMaximized(maximized)
      }
    }

    const handleClose = () => {
      window.electronAPI!.window.close()
    }

    // 仅当「带全屏点击拦截层的浮层」打开时禁用拖拽：此时需要让点击落到拦截层/关闭逻辑上。
    // 严禁把「搜索框有内容」「搜索历史气泡展开」纳入判据：二者长期驻留（关键词会一直留在 store 里），
    // 一旦纳入会让整个 Header 永久无法拖动；且搜索输入框与历史气泡自身已各自 no-drag，无需整体禁用。
    const isAnyDropdownOpen = showDirectoryDropdown || isNewsDropdownOpen || isUserMenuOpen

    return (
      <header
        ref={headerRef}
        className={cn(
          'relative flex-shrink-0 bg-background/98 dark:bg-background/98 backdrop-blur-md border-b border-border/60 dark:border-border/40 shadow-sm w-full flex flex-col',
          isAnyDropdownOpen ? 'z-[100]' : 'z-50'
        )}
        style={{ WebkitAppRegion: isAnyDropdownOpen ? 'no-drag' : 'drag' } as React.CSSProperties}
      >
        {/* Dropdown Overlays */}
        {(showDirectoryDropdown || isNewsDropdownOpen) && (
          <div
            className="fixed inset-0 z-[90]"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onPointerDown={e => {
              e.stopPropagation()
              if (showDirectoryDropdown) onToggleDirectoryDropdown(false)
              if (isNewsDropdownOpen) setIsNewsDropdownOpen(false)
            }}
          />
        )}

        {/* 第一排：Logo + 标题 与 动态资讯 + 窗口控制 */}
        <div
          className="flex items-center justify-between px-4 py-2 w-full gap-4 flex-nowrap relative z-[105] bg-[var(--surface-titlebar)]"
          style={{ WebkitAppRegion: isAnyDropdownOpen ? 'no-drag' : 'drag' } as React.CSSProperties}
        >
          {/* Left Side: Logo and Title */}
          <div className="flex items-center space-x-2 flex-shrink-0">
            <img
              src={isAlightBrand ? alightLogoIcon : logoIcon}
              width={24}
              height={24}
              className="object-contain flex-shrink-0"
              alt="logo"
            />
            <span className="text-base font-semibold text-foreground dark:text-foreground hidden sm:inline-block whitespace-nowrap">
              {isAlightBrand ? t('萤核千寻') : t('萤核智能文件夹')}
            </span>
          </div>

          {/* Right Side: News & Controls */}
          <div className="flex items-center justify-end space-x-3 flex-1 min-w-0 relative z-[105]">
            {/* News Carousel: J-03 下沉 NewsTicker 叶节点，5000ms tick 不再带动整个 Header 重渲染 */}
            {!isEnterprise && (
              <NewsTicker
                latestNews={!hasCloudAccount ? searchFreeTickerItems : latestNews}
                open={isNewsDropdownOpen}
                onOpenChange={setIsNewsDropdownOpen}
                dropdownTitle={!hasCloudAccount ? t('使用小贴士') : undefined}
              />
            )}

            {/* Controls Group */}
            <div className="flex items-center space-x-3 flex-shrink-0">
              {/* 全局 TTS 播放控制条：排在 Controls Group 首位 */}
              {hasVoiceTts && <GlobalTTSPlaybackBar />}

              {/* User Avatar Menu: 移至插件中心与设置按钮之前 */}
              {hasCloudAccount && (
                <div
                  data-no-drag
                  className="no-drag flex-shrink-0"
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                >
                  <UserAvatarMenu onOpenChange={setIsUserMenuOpen} />
                </div>
              )}

              {/* 插件中心全局入口按钮：弱化按钮形态（图标+文字，无胶囊），位于用户头像之后 */}
              {hasPluginCenter && (
                <button
                  type="button"
                  data-no-drag
                  data-testid="plugin-center-toggle-btn"
                  data-plugin-center-toggle="true"
                  onMouseEnter={prefetchPluginCenterOverlay}
                  onFocus={prefetchPluginCenterOverlay}
                  onClick={() => {
                    if (!isPluginCenterOpen) {
                      clearGlobalSearch()
                      setLocalSearchInput('')
                    }
                    togglePluginCenter()
                  }}
                  style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                  className={cn(
                    'no-drag group flex-shrink-0 h-7 px-2 rounded-md text-xs font-medium transition-all duration-150 cursor-pointer flex items-center gap-1.5 select-none active:scale-95',
                    isPluginCenterOpen
                      ? 'bg-primary/10 text-primary font-semibold hover:bg-primary/15'
                      : 'text-muted-foreground hover:text-foreground hover:bg-accent/60'
                  )}
                  title={isPluginCenterOpen ? t('关闭插件中心') : t('插件中心')}
                >
                  <MaterialIcon
                    icon={isPluginCenterOpen ? 'close' : 'extension'}
                    className={cn(
                      'text-sm leading-none transition-colors',
                      isPluginCenterOpen
                        ? 'text-primary'
                        : 'text-muted-foreground group-hover:text-foreground'
                    )}
                  />
                  <span>{isPluginCenterOpen ? t('关闭插件中心') : t('插件中心')}</span>
                </button>
              )}

              {/* 设置入口按钮：弱化按钮形态（图标+文字，无胶囊），紧随插件中心之后 */}
              <button
                type="button"
                data-no-drag
                data-testid="header-settings-btn"
                onMouseEnter={prefetchSystemSettingsDialog}
                onFocus={prefetchSystemSettingsDialog}
                onClick={() => useSettingsStore.getState().openSettings()}
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                className="no-drag group flex-shrink-0 h-7 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-all duration-150 cursor-pointer flex items-center gap-1.5 select-none active:scale-95"
                title={t('设置')}
              >
                <MaterialIcon
                  icon="settings"
                  className="text-sm leading-none text-muted-foreground group-hover:text-foreground transition-colors"
                />
                <span>{t('设置')}</span>
              </button>

              {/* 萤核千寻：设置按钮旁展示官网、微信群与关于入口 */}
              {!hasCloudAccount && (
                <>
                  <button
                    type="button"
                    data-no-drag
                    data-testid="header-website-btn"
                    onClick={() => {
                      void openExternalLink(editionPolicy.identity.websiteOrigin)
                    }}
                    style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                    className="no-drag group flex-shrink-0 h-7 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-all duration-150 cursor-pointer flex items-center gap-1.5 select-none active:scale-95"
                    title={t('官网')}
                  >
                    <MaterialIcon
                      icon="language"
                      className="text-sm leading-none text-muted-foreground group-hover:text-foreground transition-colors"
                    />
                    <span>{t('官网')}</span>
                  </button>
                  <button
                    type="button"
                    data-no-drag
                    data-testid={
                      useIntlCommunity ? 'header-telegram-btn' : 'header-wechat-group-btn'
                    }
                    onClick={() =>
                      useIntlCommunity ? setTelegramQrOpen(true) : setWechatQrOpen(true)
                    }
                    style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                    className="no-drag group flex-shrink-0 h-7 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-all duration-150 cursor-pointer flex items-center gap-1.5 select-none active:scale-95"
                    title={useIntlCommunity ? 'Telegram' : t('微信群')}
                  >
                    <MaterialIcon
                      icon="forum"
                      className="text-sm leading-none text-muted-foreground group-hover:text-foreground transition-colors"
                    />
                    <span>{useIntlCommunity ? 'Telegram' : t('微信群')}</span>
                  </button>
                  <button
                    type="button"
                    data-no-drag
                    data-testid="header-about-btn"
                    onClick={() => setAboutDialogOpen(true)}
                    style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                    className="no-drag group flex-shrink-0 h-7 px-2 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-all duration-150 cursor-pointer flex items-center gap-1.5 select-none active:scale-95"
                    title={t('关于')}
                  >
                    <MaterialIcon
                      icon="info"
                      className="text-sm leading-none text-muted-foreground group-hover:text-foreground transition-colors"
                    />
                    <span>{t('关于')}</span>
                  </button>
                </>
              )}

              {/* Window Controls */}
              <div
                className="flex items-center space-x-1 pl-2 border-l border-border/40 dark:border-white/10 ml-1 flex-shrink-0"
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              >
                <button
                  onClick={handleMinimize}
                  className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  title={t('最小化')}
                >
                  <MaterialIcon
                    icon="minimize"
                    className="text-muted-foreground text-lg leading-none"
                  />
                </button>
                <button
                  onClick={handleMaximize}
                  className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-accent hover:text-accent-foreground transition-colors cursor-pointer"
                  title={isMaximized ? t('恢复') : t('最大化')}
                >
                  <MaterialIcon
                    icon={isMaximized ? 'fullscreen_exit' : 'fullscreen'}
                    className="text-muted-foreground text-lg leading-none"
                  />
                </button>
                <button
                  onClick={handleClose}
                  className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-destructive hover:text-destructive-foreground transition-colors cursor-pointer"
                  title={t('关闭')}
                >
                  <MaterialIcon
                    icon="close"
                    className="text-muted-foreground text-lg leading-none"
                  />
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* 第二排：拉通背景、无圆角的统一 Hub 与弹性宽度自适应搜索框 */}
        {/* 拖拽：本排不整体设 no-drag，条带空白处继承 header 的 drag；仅 Hub 与搜索框各自 no-drag */}
        <div
          ref={hubRowRef}
          className="flex items-center w-full min-w-0 gap-3 sm:gap-4 md:gap-6 px-3 sm:px-4 py-1.5 border-t border-[var(--surface-band-border)] bg-[var(--surface-hub)] shadow-[inset_0_1px_0_hsl(0_0%_100%/0.55)] dark:shadow-[inset_0_1px_0_hsl(0_0%_100%/0.04)] relative z-[95]"
        >
          {/* Hub 区域：工作目录选择器 + 步骤指示器（移除独立外层胶囊与圆角，与第二排背景融为一体；空间不足时允许等比压缩） */}
          <div
            ref={hubRef}
            data-testid="directory-header-hub"
            className="flex items-center shrink min-w-0 gap-1"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
            onClickCapture={() => {
              if (usePluginCenterStore.getState().isOverlayOpen) {
                usePluginCenterStore.getState().closeOverlay()
              }
            }}
          >
            {/* Directory Selector */}
            <div
              className="relative shrink-0"
              ref={dropdownRef}
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              onPointerDown={e => e.stopPropagation()}
            >
              <button
                className={cn(
                  'flex items-center gap-1.5 px-3 py-1.5 rounded-full transition-all duration-200 cursor-pointer',
                  'border text-sm font-semibold whitespace-nowrap',
                  showDirectoryDropdown
                    ? [
                        'bg-background dark:bg-background/60',
                        'text-foreground dark:text-foreground',
                        'border-border/60 dark:border-border/40',
                        'shadow-[0_1px_4px_hsl(0_0%_0%/0.1)] dark:shadow-[0_1px_4px_hsl(0_0%_0%/0.25)]'
                      ]
                    : [
                        'bg-transparent text-muted-foreground',
                        'border-transparent',
                        'hover:bg-background/70 dark:hover:bg-white/[0.06]',
                        'hover:text-foreground',
                        'hover:border-border/40 dark:hover:border-white/10'
                      ]
                )}
                onMouseEnter={!hasMultiWorkspace ? prefetchWorkspaceSettingsDialog : undefined}
                onFocus={!hasMultiWorkspace ? prefetchWorkspaceSettingsDialog : undefined}
                onClick={() => {
                  if (!hasMultiWorkspace) {
                    if (usePluginCenterStore.getState().isOverlayOpen) {
                      usePluginCenterStore.getState().closeOverlay()
                    }
                    if (currentWorkspaceDirectory) {
                      useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                        workspaceId: currentWorkspaceDirectory.id
                      })
                    } else {
                      onAddWorkspaceDirectory('PRIVATE')
                    }
                    return
                  }
                  if (!showDirectoryDropdown && globalSearchKeyword) {
                    clearGlobalSearch()
                    setLocalSearchInput('')
                  }
                  if (usePluginCenterStore.getState().isOverlayOpen) {
                    usePluginCenterStore.getState().closeOverlay()
                  }
                  onToggleDirectoryDropdown()
                }}
                title={
                  !hasMultiWorkspace
                    ? currentWorkspaceDirectory
                      ? t('工作目录设置')
                      : t('选择本地文件夹')
                    : t('当前工作目录: {name}，点击切换', {
                        name: currentWorkspaceDirectory?.name || t('未选择')
                      })
                }
              >
                {hasMultiWorkspace && (
                  <MaterialIcon
                    icon={
                      currentWorkspaceDirectory?.type === 'SPEEDY'
                        ? 'rocket_launch'
                        : currentWorkspaceDirectory?.type === 'PRIVATE'
                          ? 'lock'
                          : isRealDirectory
                            ? 'folder_open'
                            : 'folder_special'
                    }
                    className={cn(
                      'text-[15px] transition-colors duration-200 leading-none',
                      showDirectoryDropdown ? 'text-primary' : 'text-primary'
                    )}
                  />
                )}
                <span className="transition-colors duration-200 max-w-[120px] truncate">
                  {currentWorkspaceDirectory?.name || t('未选择')}
                </span>
                {hasMultiWorkspace && (
                  <MaterialIcon
                    icon={showDirectoryDropdown ? 'arrow_drop_up' : 'arrow_drop_down'}
                    className="text-[16px] leading-none transition-transform duration-200 text-current opacity-60"
                  />
                )}
              </button>

              {/* Directory Dropdown：萤核千寻单目录模式不展示下拉菜单 */}
              {hasMultiWorkspace && (
                <div
                  className={cn(
                    'absolute top-full left-0 mt-2 w-[620px] max-w-[calc(100vw-32px)] bg-popover border border-[var(--surface-border)] rounded-xl surface-elev-3 z-[100] overflow-hidden origin-top transition-all duration-200 ease-out',
                    showDirectoryDropdown
                      ? 'opacity-100 translate-y-0 scale-100 pointer-events-auto'
                      : 'opacity-0 -translate-y-2 scale-95 pointer-events-none'
                  )}
                >
                  <div className="flex flex-col sm:flex-row divide-y sm:divide-y-0 sm:divide-x divide-border/60 dark:divide-border/40">
                    {/* 左侧：切换工作区专区 */}
                    <div className="w-full sm:w-[250px] flex-shrink-0 flex flex-col bg-[var(--surface-sidebar)]">
                      {/* 左栏标头 */}
                      <div className="flex items-center justify-between px-3 pt-3 pb-2 shrink-0">
                        <div className="flex items-center gap-1.5">
                          <MaterialIcon icon="sync_alt" className="text-xs text-primary" />
                          <span className="text-[11px] font-bold text-foreground uppercase tracking-wider">
                            {t('切换工作区')}
                          </span>
                        </div>
                        <span className="text-[10px] text-muted-foreground bg-muted px-1.5 py-0.5 rounded-full font-mono">
                          {workspaceDirectories.length}
                        </span>
                      </div>

                      {/* 目录列表：有目录时在双栏布局下以 sm:absolute 填满左栏剩余高度（消除底部统计栏下方留白且防反向撑高），空目录保持正常文档流防多语折行裁剪 */}
                      <div
                        data-testid="workspace-dropdown-list-wrapper"
                        className={cn(
                          'relative flex-1 min-h-0',
                          workspaceDirectories.length > 0 && 'sm:min-h-[220px]'
                        )}
                      >
                        <div
                          data-testid="workspace-dropdown-list"
                          className={cn(
                            'max-h-72 overflow-y-auto px-1.5 pb-2 space-y-0.5',
                            workspaceDirectories.length > 0 &&
                              'sm:max-h-none sm:absolute sm:inset-0'
                          )}
                        >
                          {workspaceDirectories.length === 0 ? (
                            <div className="p-4 text-center text-xs text-muted-foreground">
                              {t('暂无工作目录')}
                            </div>
                          ) : (
                            (() => {
                              let speedyCount = 0
                              let privateCount = 0
                              return workspaceDirectories.map(directory => {
                                const isSpeedy = directory.type === 'SPEEDY'
                                const isPrivate = directory.type === 'PRIVATE'
                                let isExpired = false
                                if (computed_limits) {
                                  if (isSpeedy) {
                                    if (speedyCount >= (computed_limits.speedy_dir_slot_limit ?? 3))
                                      isExpired = true
                                    speedyCount++
                                  }
                                  if (isPrivate) {
                                    if (
                                      privateCount >= (computed_limits.private_dir_slot_limit ?? 3)
                                    )
                                      isExpired = true
                                    privateCount++
                                  }
                                }

                                const isSelectedDir =
                                  currentWorkspaceDirectory?.path && directory.path
                                    ? (
                                        window.electronAPI?.utils?.isPathEqual ||
                                        ((a: string, b: string) => a === b)
                                      )(currentWorkspaceDirectory.path, directory.path)
                                    : currentWorkspaceDirectory?.path === directory.path

                                return (
                                  <div
                                    key={directory.path}
                                    className={cn(
                                      'w-full flex items-center space-x-2.5 px-2.5 py-2 text-xs rounded-lg text-left transition-colors cursor-pointer',
                                      isExpired
                                        ? 'opacity-40 hover:opacity-60 hover:bg-accent/50'
                                        : 'hover:bg-accent hover:text-accent-foreground',
                                      isSelectedDir
                                        ? 'bg-primary/10 text-primary font-medium'
                                        : 'text-foreground'
                                    )}
                                    onClick={() => onSelectWorkspaceDirectory(directory)}
                                    role="button"
                                    tabIndex={0}
                                    onKeyDown={e => {
                                      if (e.key === 'Enter') onSelectWorkspaceDirectory(directory)
                                    }}
                                    title={
                                      isExpired
                                        ? t('已超出目录插槽限制，点击可激活')
                                        : t('切换到工作目录: {path}', { path: directory.path })
                                    }
                                  >
                                    <MaterialIcon
                                      icon={
                                        isExpired
                                          ? 'lock'
                                          : directory.type === 'SPEEDY'
                                            ? 'rocket_launch'
                                            : directory.type === 'PRIVATE'
                                              ? 'lock'
                                              : 'folder'
                                      }
                                      className={cn(
                                        'text-sm shrink-0',
                                        isSelectedDir && !isExpired
                                          ? 'text-primary'
                                          : 'text-muted-foreground'
                                      )}
                                    />
                                    <div className="flex-1 min-w-0">
                                      <div className="truncate flex items-center">
                                        <span className="truncate">{directory.name}</span>
                                        {directory.type === 'SPEEDY' && (
                                          <span className="text-[10px] text-muted-foreground ml-1 shrink-0">
                                            {t('（极速）')}
                                          </span>
                                        )}
                                        {directory.type === 'PRIVATE' && (
                                          <span className="text-[10px] text-muted-foreground ml-1 shrink-0">
                                            {t('（私有）')}
                                          </span>
                                        )}
                                      </div>
                                      <div className="text-[10px] text-muted-foreground truncate font-mono">
                                        {directory.path}
                                      </div>
                                    </div>
                                    {isExpired && (
                                      <MaterialIcon
                                        icon="lock"
                                        className="text-muted-foreground text-xs shrink-0"
                                      />
                                    )}
                                    {isSelectedDir && !isExpired && (
                                      <MaterialIcon
                                        icon="check"
                                        className="text-primary text-sm shrink-0"
                                      />
                                    )}
                                  </div>
                                )
                              })
                            })()
                          )}
                        </div>
                      </div>

                      {/* 左栏底部统计与开发模式分支标识 */}
                      <div className="px-3 py-2 border-t border-border/40 text-[10px] text-muted-foreground flex items-center justify-between gap-2 shrink-0">
                        <span className="shrink-0 whitespace-nowrap">
                          {t('共 {count} 个工作目录', { count: workspaceDirectories.length })}
                        </span>
                        {typeof __IS_DEV__ !== 'undefined' &&
                          __IS_DEV__ &&
                          (() => {
                            const devBuildLabel = getDevBuildLabel(t)
                            if (!devBuildLabel) return null
                            return (
                              /* 开发模式标识：区域 - 环境 - Worktree/分支名，便于区分多 Worktree 并发实例 */
                              <span
                                data-testid="workspace-dropdown-dev-build-label"
                                className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 font-medium min-w-0 truncate"
                                title={`${t('开发模式标识：区域 - 环境 - 分支')} (${devBuildLabel})`}
                              >
                                {devBuildLabel}
                              </span>
                            )
                          })()}
                      </div>
                    </div>

                    {/* 右侧：醒目的当前工作区策略配置与保持原样的新建按钮 */}
                    <div className="w-full sm:w-[370px] flex-1 flex flex-col p-3.5 space-y-3.5 bg-popover">
                      {/* 醒目的「当前工作区设置」卡片：列表内一个目录都没有时整块隐藏（仅留「添加新工作目录」），有目录但未选中则展示占位卡片 */}
                      {workspaceDirectories.length > 0 && (
                        <div className="rounded-xl border border-primary/25 dark:border-primary/20 bg-gradient-to-br from-primary/10 via-primary/5 to-transparent p-3 shadow-sm hover:border-primary/45 transition-all">
                          {/* 卡片顶栏：当前工作区标题 */}
                          <div className="flex items-center justify-between mb-2">
                            <div className="flex items-center gap-1.5">
                              <span className="flex h-1.5 w-1.5 rounded-full bg-primary animate-pulse" />
                              <span className="text-[10px] font-bold uppercase tracking-wider text-primary">
                                {t('当前工作区设置')}
                              </span>
                            </div>
                          </div>

                          {/* 当前工作区名称与路径（未选中时只留占位文案，底部不再留多余间距） */}
                          <div
                            className={cn(
                              'flex items-start gap-2.5',
                              activeWorkspaceDir ? 'mb-2.5' : 'mb-0'
                            )}
                          >
                            <div className="w-8 h-8 rounded-lg bg-primary/15 text-primary flex items-center justify-center shrink-0 mt-0.5">
                              <MaterialIcon
                                icon={
                                  activeWorkspaceDir?.type === 'SPEEDY'
                                    ? 'rocket_launch'
                                    : activeWorkspaceDir?.type === 'PRIVATE'
                                      ? 'lock'
                                      : 'folder'
                                }
                                className="text-base"
                              />
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-xs text-foreground truncate">
                                  {activeWorkspaceDir?.name || t('未选择工作目录')}
                                </span>
                                {activeWorkspaceDir?.type === 'SPEEDY' && (
                                  <span className="text-[9px] px-1.5 py-0.2 rounded font-semibold shrink-0 bg-primary/20 text-primary">
                                    {t('极速')}
                                  </span>
                                )}
                                {activeWorkspaceDir?.type === 'PRIVATE' && (
                                  <span className="text-[9px] px-1.5 py-0.2 rounded font-semibold shrink-0 bg-violet-500/20 text-violet-400 dark:text-violet-300">
                                    {t('私有')}
                                  </span>
                                )}
                              </div>
                              <div
                                className="text-[10px] text-muted-foreground truncate font-mono mt-0.5"
                                title={activeWorkspaceDir?.path || ''}
                              >
                                {activeWorkspaceDir?.path || t('点击左侧列表选择工作目录')}
                              </div>
                            </div>
                          </div>

                          {/* 配置状态卡：默认参数 | 工作流参数 | 用户自定义配置 三层闭环；萤核千寻（search_free）无工作流体系，整块隐藏 */}
                          {activeWorkspaceDir && hasWorkflowEngine && (
                            <div className="rounded-xl bg-background/80 dark:bg-black/30 border border-border/60 dark:border-border/40 p-3 space-y-2">
                              <div className="flex items-start gap-2">
                                <div
                                  className={cn(
                                    'mt-0.5 flex items-center justify-center w-6 h-6 rounded-md shrink-0',
                                    configStatus.bound
                                      ? 'bg-primary/15 text-primary'
                                      : 'bg-muted-foreground/10 text-muted-foreground'
                                  )}
                                >
                                  <MaterialIcon
                                    icon={configStatus.bound ? 'link' : 'tune'}
                                    className="text-sm"
                                  />
                                </div>
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="text-xs font-semibold text-foreground leading-snug break-words">
                                    {configStatus.headline}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground leading-relaxed">
                                    {configStatus.desc}
                                  </div>
                                </div>
                              </div>
                              {configStatus.customCount > 0 && (
                                <div className="flex items-center gap-1.5 rounded-lg bg-primary/8 dark:bg-primary/10 border border-primary/15 px-2 py-1.5">
                                  <MaterialIcon
                                    icon="tune"
                                    className="text-xs text-primary shrink-0"
                                  />
                                  <span className="text-[11px] font-medium text-primary">
                                    {t('另有 {count} 项自定义配置', {
                                      count: configStatus.customCount
                                    })}
                                  </span>
                                </div>
                              )}
                            </div>
                          )}

                          {/* 卡片底部操作按钮：完整版为双按钮（工作流向导 + 工作目录设置），萤核千寻仅展示全宽「工作目录设置」按钮 */}
                          {activeWorkspaceDir && (
                            <div
                              className={cn(
                                'grid gap-2 mt-2.5',
                                !hasWorkflowEngine ? 'grid-cols-1' : 'grid-cols-2'
                              )}
                            >
                              {hasWorkflowEngine && (
                                <Button
                                  size="sm"
                                  variant={configStatus.bound ? 'outline' : 'default'}
                                  className={cn(
                                    'h-8 w-full min-w-0 overflow-hidden px-2.5 text-xs font-semibold gap-1.5 cursor-pointer',
                                    configStatus.bound
                                      ? 'border-primary/25 bg-primary/8 text-primary hover:bg-primary/15 hover:text-primary hover:border-primary/40 shadow-none dark:border-primary/25 dark:bg-primary/10'
                                      : 'bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm'
                                  )}
                                  onMouseEnter={prefetchWorkspaceSettingsDialog}
                                  onFocus={prefetchWorkspaceSettingsDialog}
                                  onClick={() => {
                                    onToggleDirectoryDropdown(false)
                                    useSettingsStore
                                      .getState()
                                      .openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                                        workspaceId: activeWorkspaceDir?.id,
                                        targetTab: 'wizard'
                                      })
                                  }}
                                  title={
                                    configStatus.bound
                                      ? t('重新挑选工作流并替换当前方案')
                                      : t('打开向导为这个文件夹挑选合适的整理方案')
                                  }
                                >
                                  <MaterialIcon icon="auto_awesome" className="text-sm shrink-0" />
                                  <span className="truncate">
                                    {configStatus.bound ? t('重新绑定工作流') : t('工作流向导')}
                                  </span>
                                </Button>
                              )}
                              <Button
                                size="sm"
                                className="h-8 w-full min-w-0 overflow-hidden px-2.5 text-xs font-semibold gap-1.5 bg-primary text-primary-foreground hover:bg-primary/90 shadow-sm cursor-pointer"
                                onMouseEnter={prefetchWorkspaceSettingsDialog}
                                onFocus={prefetchWorkspaceSettingsDialog}
                                onClick={() => {
                                  onToggleDirectoryDropdown(false)
                                  useSettingsStore
                                    .getState()
                                    .openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                                      workspaceId: activeWorkspaceDir?.id
                                    })
                                }}
                                title={t('修改当前文件夹的分析选项、过滤规则与目录维护')}
                              >
                                <MaterialIcon icon="tune" className="text-sm shrink-0" />
                                <span className="truncate">{t('工作目录设置')}</span>
                              </Button>
                            </div>
                          )}
                        </div>
                      )}

                      {/* 添加新工作目录双卡片：萤核千寻已有工作目录时整块隐藏（单目录配额），仅无目录时展示 */}
                      {(hasMultiWorkspace || workspaceDirectories.length === 0) && (
                        <div className="pt-2 border-t border-border/50 space-y-2">
                          {/* 区块小标题 */}
                          <div className="px-0.5 flex items-center gap-1.5">
                            <div className="flex items-center justify-center w-4 h-4 rounded-md bg-primary/15 dark:bg-primary/20">
                              <MaterialIcon
                                icon="create_new_folder"
                                className="text-[11px] text-primary"
                              />
                            </div>
                            <span className="text-[11px] font-bold text-foreground/80 tracking-wide">
                              {t('添加新工作目录')}
                            </span>
                          </div>

                          {/* 添加工作目录入口：萤核千寻展示美化后的单张大卡片按钮，完整版保留双卡片 */}
                          {!hasMultiWorkspace ? (
                            <button
                              type="button"
                              data-testid="header-select-local-dir-btn"
                              className="group relative w-full flex flex-col items-center justify-center gap-2 px-4 py-5 rounded-2xl border border-dashed border-primary/45 dark:border-primary/40 bg-gradient-to-br from-primary/10 via-primary/5 to-transparent dark:from-primary/15 dark:via-primary/8 dark:to-transparent hover:border-primary/80 hover:from-primary/15 hover:via-primary/10 hover:shadow-md hover:shadow-primary/15 hover:-translate-y-0.5 active:translate-y-0 transition-all duration-200 cursor-pointer overflow-hidden text-center"
                              onClick={() => {
                                onAddWorkspaceDirectory('PRIVATE')
                              }}
                              title={t('选择本地文件夹')}
                            >
                              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-primary/15 text-primary ring-1 ring-primary/20 shadow-xs transition-transform duration-200 group-hover:scale-110">
                                <MaterialIcon icon="create_new_folder" className="text-2xl" />
                              </div>
                              <div className="space-y-0.5">
                                <div className="text-sm font-semibold text-foreground group-hover:text-primary transition-colors">
                                  {t('选择本地文件夹')}
                                </div>
                                <div className="text-[11px] text-muted-foreground">
                                  {t('本地离线检索，选择目录即刻开始')}
                                </div>
                              </div>
                            </button>
                          ) : (
                            <div className="grid grid-cols-2 gap-2">
                              {/* 添加极速目录卡片 */}
                              <button
                                type="button"
                                className={cn(
                                  'group relative flex flex-col items-center justify-center p-3 rounded-xl border border-dashed transition-all duration-300 overflow-hidden',
                                  isEnterprise
                                    ? 'border-muted-foreground/20 text-muted-foreground/40 cursor-not-allowed opacity-40 bg-muted/20'
                                    : 'border-primary/40 dark:border-primary/35 text-primary cursor-pointer hover:border-primary/75 dark:hover:border-primary/60 hover:shadow-md hover:shadow-primary/10 dark:hover:shadow-primary/5 hover:-translate-y-0.5 active:translate-y-0 bg-gradient-to-br from-primary/8 to-primary/3 dark:from-primary/10 dark:to-primary/5 hover:from-primary/14 hover:to-primary/6 dark:hover:from-primary/15 dark:hover:to-primary/8'
                                )}
                                onClick={() => {
                                  if (isEnterprise) return
                                  onAddWorkspaceDirectory('SPEEDY')
                                }}
                                title={
                                  isEnterprise
                                    ? t('企业版暂不支持极速目录')
                                    : t('创建极速目录（推荐）')
                                }
                                disabled={isEnterprise}
                              >
                                {/* 光晕背景 */}
                                {!isEnterprise && (
                                  <div className="absolute inset-0 bg-radial from-primary/10 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />
                                )}
                                {/* 推荐角标 - 直接定位在button角落，依靠button的overflow-hidden裁切 */}
                                {!isEnterprise && (
                                  <div className="absolute top-1 -right-3 bg-gradient-to-br from-primary to-primary/80 text-primary-foreground text-[8px] font-black px-5 py-0.5 rotate-45 shadow-sm uppercase tracking-tighter pointer-events-none">
                                    ⭐
                                  </div>
                                )}
                                {/* 图标 + 右下角「+」新建徽标 */}
                                <div className="relative z-10 flex items-center justify-center w-9 h-9 rounded-full bg-primary/10 dark:bg-primary/15 group-hover:bg-primary/20 dark:group-hover:bg-primary/25 transition-all duration-300 mb-2 group-hover:scale-105">
                                  <MaterialIcon
                                    icon="rocket_launch"
                                    className="text-lg text-primary group-hover:-rotate-12 transition-transform duration-500"
                                  />
                                  <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-xs ring-2 ring-background">
                                    <MaterialIcon icon="add" className="text-[11px] font-bold" />
                                  </span>
                                </div>
                                <span className="inline-flex items-center justify-center gap-0.5 text-xs font-bold relative z-10 text-primary dark:text-primary">
                                  <MaterialIcon icon="add" className="text-[13px]" />
                                  <span>{t('添加')}</span>
                                  <span>{t('极速目录')}</span>
                                </span>
                                <p
                                  className="text-[10px] opacity-75 dark:opacity-70 text-center mt-1 leading-tight relative z-10 text-primary/85 dark:text-primary/80 w-full truncate"
                                  title={t('共享分析数据，极速分析')}
                                >
                                  {t('共享分析数据，极速分析')}
                                </p>
                              </button>
                              {/* 添加私有目录卡片 */}
                              <button
                                type="button"
                                className="group relative flex flex-col items-center justify-center p-3 rounded-xl border border-dashed border-border/80 dark:border-border/60 cursor-pointer overflow-hidden transition-all duration-300 bg-gradient-to-br from-muted/40 to-muted/20 dark:from-muted/20 dark:to-muted/10 hover:border-violet-400/60 dark:hover:border-violet-500/50 hover:shadow-md hover:shadow-violet-500/8 dark:hover:shadow-violet-500/5 hover:-translate-y-0.5 active:translate-y-0 hover:from-violet-50/60 hover:to-violet-50/20 dark:hover:from-violet-900/15 dark:hover:to-violet-900/8"
                                onClick={() => {
                                  onAddWorkspaceDirectory('PRIVATE')
                                }}
                                title={t('创建私有目录')}
                              >
                                {/* 光晕背景 */}
                                <div className="absolute inset-0 bg-radial from-violet-500/8 via-transparent to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500" />
                                {/* 图标 + 右下角「+」新建徽标 */}
                                <div className="relative z-10 flex items-center justify-center w-9 h-9 rounded-full bg-muted/60 dark:bg-muted/30 group-hover:bg-violet-100/70 dark:group-hover:bg-violet-900/25 transition-all duration-300 mb-2 group-hover:scale-105">
                                  <MaterialIcon
                                    icon="lock"
                                    className="text-lg text-muted-foreground group-hover:text-violet-500 dark:group-hover:text-violet-400 transition-colors duration-300"
                                  />
                                  <span className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full bg-foreground/80 group-hover:bg-violet-600 text-background flex items-center justify-center shadow-xs ring-2 ring-background transition-colors">
                                    <MaterialIcon icon="add" className="text-[11px] font-bold" />
                                  </span>
                                </div>
                                <span className="inline-flex items-center justify-center gap-0.5 text-xs font-bold relative z-10 text-foreground/85 group-hover:text-foreground transition-colors duration-300">
                                  <MaterialIcon icon="add" className="text-[13px]" />
                                  <span>{t('添加')}</span>
                                  <span>{t('私有目录')}</span>
                                </span>
                                <p
                                  className="text-[10px] opacity-70 text-center mt-1 leading-tight relative z-10 text-muted-foreground group-hover:opacity-85 transition-opacity duration-300 w-full truncate"
                                  title={t('分析数据不上云，数据私密')}
                                >
                                  {t('分析数据不上云，数据私密')}
                                </p>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 工作目录设置快捷齿轮图标：紧邻工作目录下拉选择器右侧 */}
            <button
              type="button"
              data-no-drag
              data-testid="workspace-settings-gear-btn"
              style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              onMouseEnter={prefetchWorkspaceSettingsDialog}
              onFocus={prefetchWorkspaceSettingsDialog}
              onClick={() => {
                if (showDirectoryDropdown) {
                  onToggleDirectoryDropdown(false)
                }
                useSettingsStore.getState().openSettings(SettingsCategory.WORKSPACE_CONFIG, {
                  workspaceId: currentWorkspaceDirectory?.id
                })
              }}
              className="w-7 h-7 flex items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-background/70 dark:hover:bg-white/[0.06] border border-transparent hover:border-border/40 dark:hover:border-white/10 transition-all duration-150 cursor-pointer flex-shrink-0"
              title={t('工作目录设置')}
              aria-label={t('配置当前工作目录')}
            >
              <MaterialIcon icon="settings" className="text-[16px] leading-none" />
            </button>

            {/* Divider */}
            <div className="w-px h-5 bg-border/40 dark:bg-white/[0.07] flex-shrink-0 mx-0.5" />

            {/* Workflow Stepper */}
            <div ref={stepperWrapperRef} className="px-0.5 min-w-0 flex-1">
              <Stepper
                steps={STEPS}
                currentPath={currentStepPath}
                availableWidth={stepperAvailableWidth}
                onStepClick={path => {
                  if (path === '/analyzed-directory') {
                    markFirstAnalyzedAutoJumpDone()
                    if (hasNewFiles) {
                      localStorage.setItem('tooltip_dismissed_header_analyzed_badge_hint', 'true')
                    }
                    setHasNewFiles(false)
                  }
                  clearGlobalSearch()
                  if (usePluginCenterStore.getState().isOverlayOpen) {
                    usePluginCenterStore.getState().closeOverlay()
                  }
                  navigate(path)
                }}
              />
            </div>
          </div>

          {/* Elevated Search Bar: 右对齐（ml-auto 吸收剩余空间），弹性自适应宽度，与 Hub 保持弹性间距 */}
          <div
            ref={searchContainerRef}
            className="relative flex items-center flex-1 min-w-[120px] sm:min-w-[160px] md:min-w-[200px] max-w-2xl ml-auto z-[95]"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <PersistentTooltip
              mode="badge"
              id={ONBOARDING_BADGES.ANALYZED_HEADER_SEARCH.id}
              step={ONBOARDING_BADGES.ANALYZED_HEADER_SEARCH.step}
              position={ONBOARDING_BADGES.ANALYZED_HEADER_SEARCH.position}
              triggerClassName="w-full"
              visible={currentPath === '/analyzed-directory'}
            >
              <div className="relative flex items-center group w-full">
                <span className="absolute left-3 pointer-events-none z-10 inline-flex items-center">
                  <MaterialIcon
                    icon="search"
                    className={cn(
                      'text-[17px] transition-colors duration-200',
                      localSearchInput
                        ? 'text-primary'
                        : 'text-muted-foreground/80 group-hover:text-foreground'
                    )}
                  />
                </span>
                <input
                  ref={searchInputRef}
                  data-testid="global-search-input"
                  type="text"
                  value={localSearchInput}
                  onFocus={() => {
                    setShowHistoryPopover(true)
                    setActiveSuggestionIndex(-1)
                  }}
                  onChange={e => {
                    const val = e.target.value
                    setLocalSearchInput(val)
                    setShowHistoryPopover(true)
                    setActiveSuggestionIndex(-1)
                    const isNativeComposing =
                      (e.nativeEvent as any)?.isComposing ?? isComposingRef.current
                    if (!isNativeComposing) {
                      if (val.trim() && usePluginCenterStore.getState().isOverlayOpen) {
                        usePluginCenterStore.getState().closeOverlay()
                      }
                      setGlobalSearchKeyword(val)
                      onSearch?.(val)
                    }
                  }}
                  onKeyDown={e => {
                    if (showHistoryPopover && historySuggestions.length > 0) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        setActiveSuggestionIndex(prev =>
                          prev < historySuggestions.length - 1 ? prev + 1 : 0
                        )
                        return
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        setActiveSuggestionIndex(prev =>
                          prev > 0 ? prev - 1 : historySuggestions.length - 1
                        )
                        return
                      }
                      if (e.key === 'Enter' && activeSuggestionIndex >= 0) {
                        e.preventDefault()
                        const chosen = historySuggestions[activeSuggestionIndex]
                        setLocalSearchInput(chosen)
                        setGlobalSearchKeyword(chosen)
                        addSearchHistory(chosen, 'global')
                        onSearch?.(chosen)
                        setShowHistoryPopover(false)
                        setActiveSuggestionIndex(-1)
                        return
                      }
                    }

                    if (e.key === 'Enter') {
                      // 若处于输入法组词中，交由 compositionend 处理，避免截断拼音
                      if ((e.nativeEvent as any)?.isComposing || isComposingRef.current) {
                        return
                      }
                      e.preventDefault()
                      const finalKeyword = (
                        searchInputRef.current?.value ?? localSearchInput
                      ).trim()
                      if (finalKeyword) {
                        setLocalSearchInput(finalKeyword)
                        setGlobalSearchKeyword(finalKeyword)
                        addSearchHistory(finalKeyword, 'global')
                        onSearch?.(finalKeyword)
                      }
                      setShowHistoryPopover(false)
                      setActiveSuggestionIndex(-1)
                      return
                    }

                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setShowHistoryPopover(false)
                      setActiveSuggestionIndex(-1)
                      setLocalSearchInput('')
                      clearGlobalSearch()
                      searchInputRef.current?.blur()
                    }
                  }}
                  onCompositionStart={() => {
                    isComposingRef.current = true
                  }}
                  onCompositionEnd={e => {
                    isComposingRef.current = false
                    // 健壮获取上屏文本：优先 DOM 真实值，兜底 event 目标值
                    const val =
                      searchInputRef.current?.value ??
                      (e.target as HTMLInputElement)?.value ??
                      e.currentTarget.value
                    setLocalSearchInput(val)
                    setGlobalSearchKeyword(val)
                    onSearch?.(val)
                  }}
                  onBlur={() => {
                    if (isComposingRef.current) {
                      isComposingRef.current = false
                      const val = searchInputRef.current?.value ?? localSearchInput
                      setLocalSearchInput(val)
                      setGlobalSearchKeyword(val)
                      onSearch?.(val)
                    }
                  }}
                  placeholder={t('自然语言搜索文件...')}
                  className={cn(
                    'w-full h-9 rounded-full pl-8.5 text-xs transition-all duration-200 ease-out select-text',
                    localSearchInput ? 'pr-26' : 'pr-16',
                    // 亮色用纯白表面 + 实色描边 + 分层阴影，从 Hub 灰带上浮起；
                    // 暗色令牌沿用原有的半透明底与透明边，不改变暗色观感
                    'bg-[var(--surface-field)] border border-[var(--surface-field-border)] surface-elev-1',
                    // 默认即有可见边框；聚焦或已输入搜索文本时再切换为主色高亮
                    'text-foreground placeholder:text-muted-foreground/90 dark:placeholder:text-muted-foreground/60',
                    'focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/60 focus:shadow-md',
                    // 已有搜索文本时常亮高亮（与聚焦态同款），便于一眼识别当前处于搜索状态
                    localSearchInput.trim().length > 0 &&
                      'border-primary/60 ring-2 ring-primary/20 shadow-md'
                  )}
                  title={t('全域混合搜索（支持未分析与已分析文件）')}
                />
                {localSearchInput ? (
                  <button
                    type="button"
                    onClick={() => {
                      setLocalSearchInput('')
                      clearGlobalSearch()
                      setShowHistoryPopover(false)
                      setActiveSuggestionIndex(-1)
                      searchInputRef.current?.focus()
                    }}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 h-6 px-2 rounded-full flex items-center gap-1 bg-muted/80 hover:bg-muted text-muted-foreground hover:text-foreground text-[11px] font-medium transition-all duration-150 cursor-pointer border border-border/50 hover:border-border active:scale-95 z-10 shadow-2xs"
                    title={t('退出搜索 (ESC)')}
                  >
                    <MaterialIcon icon="close" className="text-xs shrink-0" />
                    <span className="hidden sm:inline leading-none whitespace-nowrap">
                      {t('退出搜索')}
                    </span>
                    <kbd className="text-[9px] font-mono leading-none text-muted-foreground/80 bg-background/80 dark:bg-black/30 px-1 py-0.5 rounded border border-border/40 ml-0.5 shrink-0">
                      ESC
                    </kbd>
                  </button>
                ) : (
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 pointer-events-none hidden sm:inline-flex z-10">
                    <kbd className="text-[10px] font-mono text-muted-foreground/70 dark:text-muted-foreground/40 bg-muted/70 dark:bg-white/[0.06] px-1.5 py-0.5 rounded border border-border/60 dark:border-border/30 select-none">
                      Ctrl F
                    </kbd>
                  </span>
                )}
              </div>
            </PersistentTooltip>

            {/* 轻量搜索历史气泡 */}
            {showHistoryPopover && historySuggestions.length > 0 && (
              <div
                className="absolute top-full left-0 mt-2 w-full min-w-[280px] bg-popover/95 backdrop-blur-md border border-[var(--surface-border)] rounded-xl surface-elev-3 z-[110] overflow-hidden animate-in fade-in slide-in-from-top-1 duration-150"
                style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
              >
                <div className="px-3 py-1.5 flex items-center justify-between border-b border-border/40 text-[11px] text-muted-foreground select-none">
                  <span>{localSearchInput.trim() ? t('匹配搜索历史') : t('最近搜索')}</span>
                  <button
                    type="button"
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => {
                      clearSearchHistory()
                      setShowHistoryPopover(false)
                      setActiveSuggestionIndex(-1)
                    }}
                    className="hover:text-primary transition-colors cursor-pointer"
                  >
                    {t('清空')}
                  </button>
                </div>
                <div className="max-h-56 overflow-y-auto py-1">
                  {historySuggestions.map((suggestion, idx) => (
                    <div
                      key={suggestion}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => {
                        setLocalSearchInput(suggestion)
                        setGlobalSearchKeyword(suggestion)
                        addSearchHistory(suggestion, 'global')
                        onSearch?.(suggestion)
                        setShowHistoryPopover(false)
                        setActiveSuggestionIndex(-1)
                        searchInputRef.current?.focus()
                      }}
                      className={cn(
                        'px-3 py-1.5 flex items-center justify-between text-xs cursor-pointer transition-colors group select-none',
                        activeSuggestionIndex === idx
                          ? 'bg-accent text-accent-foreground font-medium'
                          : 'hover:bg-accent/60 text-foreground'
                      )}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1 mr-2">
                        <MaterialIcon
                          icon="history"
                          className="text-[14px] text-muted-foreground/60 shrink-0"
                        />
                        <span className="truncate">{suggestion}</span>
                      </div>
                      <button
                        type="button"
                        onMouseDown={e => e.preventDefault()}
                        onClick={e => {
                          e.stopPropagation()
                          removeSearchHistoryByKeyword(suggestion)
                        }}
                        className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-muted text-muted-foreground hover:text-foreground transition-opacity"
                        title={t('删除此条历史')}
                      >
                        <MaterialIcon icon="close" className="text-[12px]" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 恒定布局操作槽位与切换按钮组 (ISS-01/AC-1) */}
          <PersistentTooltip
            mode="badge"
            id={ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.id}
            step={ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.step}
            badgeText={ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.badgeText}
            position={ONBOARDING_BADGES.VDIR_HEADER_LAYOUT.position}
            triggerClassName="shrink-0 ml-1 sm:ml-2"
            visible={currentPath === '/virtual-directory'}
          >
            <LayoutActionSlot>
              <LayoutSwitcherButtons
                layoutPageId={
                  isSearchOverlayOpen
                    ? PAGE_IDS.SEARCH_OVERLAY
                    : currentPath === '/virtual-directory/export'
                      ? ''
                      : layoutPageId || ''
                }
              />
            </LayoutActionSlot>
          </PersistentTooltip>
        </div>

        {/* 算力争抢横幅（处于 DirectoryHeader 底边）：仅在界面卡顿且分析队列在跑时出现 */}
        <ResourceContentionBanner />

        {/* 正文搜索索引后台整理轻提示（仅在 bodyIndexReady === false 时非阻塞展示） */}
        <BodyIndexRebuildingHint className="w-full px-4 py-1 text-xs text-muted-foreground bg-muted/50 border-t border-border/40 flex items-center gap-1.5" />

        {/* 通栏 Loading 条 (处于 DirectoryHeader 底边，贯穿整个视口宽度) */}
        {isLoading && (
          <div
            data-testid="directory-header-loading-bar"
            className="absolute bottom-0 inset-x-0 h-[2px] z-[120] overflow-hidden pointer-events-none bg-primary/10"
          >
            <div className="h-full w-full bg-gradient-to-r from-transparent via-primary to-transparent animate-indeterminate-bar" />
          </div>
        )}
        {!hasCloudAccount && (
          <>
            <WechatQRDialog open={wechatQrOpen} onOpenChange={setWechatQrOpen} />
            <TelegramQRDialog open={telegramQrOpen} onOpenChange={setTelegramQrOpen} />
          </>
        )}
        {!hasCloudAccount && aboutDialogOpen && (
          <AboutDialog open={aboutDialogOpen} onOpenChange={setAboutDialogOpen} />
        )}
      </header>
    )
  }
)
