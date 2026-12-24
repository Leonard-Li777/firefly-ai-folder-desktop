import { useCallback, useEffect, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { DEFAULT_ORGANIZE_CAPACITY_LIMIT, LogCategory, logger } from '@firefly/shared'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from '../../../../common/Toast'
import { useAnalyzedDirectoryStore } from '../../../../../stores/analyzed-directory-store'
import { useConfigValue } from '../../../../../stores/settings-store'
import { useOrganizeStore } from '../../../../../stores/organize-store'
import { Stage } from '../../types'

interface UseOrganizeCapacityParams {
  /** 未切片前的全量候选待整理文件数 */
  rawToOrganizeCount: number
}

/**
 * 容量提示域：单次整理非阻断温和提示阈值（默认 10,000）与辅助筛选导航。
 * 已撤除旧版 3,000 拦截弹窗：任何规模均直接放行进入批量整理主流程，由后端无上限分批流水线承载。
 */
export function useOrganizeCapacity({ rawToOrganizeCount }: UseOrganizeCapacityParams) {
  const { t } = useVoerkaI18n(i18nScope)
  const location = useLocation()
  const navigate = useNavigate()

  const currentWorkspaceDirectory = useAnalyzedDirectoryStore(
    (s: any) => s.currentWorkspaceDirectory
  )
  const stage = useOrganizeStore(s => s.stage)
  const setStage = useOrganizeStore(s => s.setStage)

  // ─── 配置中心：非阻断温和提示阈值（生产默认 10,000，开发默认 100） ──────────────────
  // R-20 双层 getter 硬规则：渲染层禁止 getState().getConfigValue()，统一经 useConfigValue 取活值
  const organizeCapacityLimit =
    useConfigValue<number>('ORGANIZE_CAPACITY_LIMIT') ?? DEFAULT_ORGANIZE_CAPACITY_LIMIT
  const organizeFileLimitOverride = useOrganizeStore(s => s.organizeFileLimitOverride)
  const setOrganizeFileLimitOverride = useOrganizeStore(s => s.setOrganizeFileLimitOverride)
  const bypassCapacityLimit = useOrganizeStore(s => s.bypassCapacityLimit)
  const setBypassCapacityLimit = useOrganizeStore(s => s.setBypassCapacityLimit)
  const [isCapacityExceeded, setIsCapacityExceeded] = useState(false)
  const [capacityExceededCount, setCapacityExceededCount] = useState(0)
  // 历史拦截弹窗状态已退役（恒为 false），保留字段签名兼容现有解构调用方
  const [showCapacityLimitDialog, setShowCapacityLimitDialog] = useState(false)

  // 监听路由离开 /organize 页面时清理提示标记
  useEffect(() => {
    if (location.pathname !== '/organize') {
      setShowCapacityLimitDialog(false)
    }
  }, [location.pathname])

  // 返回整理首页时自动复位超限提示标记
  useEffect(() => {
    if (stage === 'root-mode-select') {
      setIsCapacityExceeded(false)
    }
  }, [stage])

  // ─── 批量整理入口直通放行（零拦截弹窗；> organizeCapacityLimit 仅记录温和提示标记） ──────
  const handleAttemptEnterModeSelect = useCallback(
    (targetStage: Stage = 'mode-select') => {
      const isMainOrganizeStage =
        targetStage !== 'root-mode-select' &&
        targetStage !== 'batch-rename' &&
        targetStage !== 'batch-tag' &&
        targetStage !== 'batch-duplicate'

      if (!isMainOrganizeStage) {
        setStage(targetStage)
        return
      }

      if (rawToOrganizeCount > organizeCapacityLimit) {
        logger.info(
          LogCategory.FILE_ORGANIZATION,
          `[整理提示] 待整理文件数 (${rawToOrganizeCount}) 超过温和提示阈值 ${organizeCapacityLimit}，直通进入分批整理流程`
        )
        setIsCapacityExceeded(true)
        setCapacityExceededCount(rawToOrganizeCount)
      } else {
        setIsCapacityExceeded(false)
        setCapacityExceededCount(0)
      }

      setShowCapacityLimitDialog(false)
      setStage(targetStage)
    },
    [organizeCapacityLimit, rawToOrganizeCount, setStage]
  )

  const handleGoToAnalyzedPage = useCallback(() => {
    setShowCapacityLimitDialog(false)
    navigate('/analyzed-directory', {
      state: {
        workspaceId: currentWorkspaceDirectory?.id,
        startInOrganizeMode: true
      }
    })
  }, [navigate, currentWorkspaceDirectory?.id])

  const handleLimitToFirst3000Files = useCallback(() => {
    setOrganizeFileLimitOverride(organizeCapacityLimit)
    setBypassCapacityLimit(false)
    setIsCapacityExceeded(false)
    setShowCapacityLimitDialog(false)
    setStage('mode-select')
    toast.success(
      t('已载入前 {count} 个文件，其余文件保留原样待后续整理', {
        count: Math.min(rawToOrganizeCount, organizeCapacityLimit).toLocaleString()
      })
    )
  }, [
    organizeCapacityLimit,
    rawToOrganizeCount,
    setOrganizeFileLimitOverride,
    setBypassCapacityLimit,
    setStage,
    t
  ])

  const handleBypassLimitAndOrganizeAll = useCallback(() => {
    setBypassCapacityLimit(true)
    setOrganizeFileLimitOverride(null)
    setIsCapacityExceeded(false)
    setShowCapacityLimitDialog(false)
    setStage('mode-select')
    toast.info(
      t('已解除容量限制，本次将整理全部 {count} 个文件', {
        count: rawToOrganizeCount.toLocaleString()
      })
    )
  }, [rawToOrganizeCount, setBypassCapacityLimit, setOrganizeFileLimitOverride, setStage, t])

  return {
    organizeCapacityLimit,
    organizeFileLimitOverride,
    setOrganizeFileLimitOverride,
    bypassCapacityLimit,
    setBypassCapacityLimit,
    isCapacityExceeded,
    setIsCapacityExceeded,
    capacityExceededCount,
    setCapacityExceededCount,
    showCapacityLimitDialog,
    setShowCapacityLimitDialog,
    handleAttemptEnterModeSelect,
    handleGoToAnalyzedPage,
    handleLimitToFirst3000Files,
    handleBypassLimitAndOrganizeAll
  }
}
