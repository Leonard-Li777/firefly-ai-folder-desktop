import React, { useState, useCallback, useMemo } from 'react'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { toast } from './Toast'
import { FooterNoticeBanner, type FooterNoticeBannerAction } from './FooterNoticeBanner'
import {
  dismissWorkspaceRecoveryBanner,
  enqueueWorkspaceRecoveryItems
} from '../../lib/workspace-policy/workspace-ai-client'
import { prefetchWorkspaceSettingsDialog } from '../../lib/workspace-settings-prefetch'

/**
 * 待补全通栏横幅 (Environment Recovery Banner)
 *
 * 显示位置：Footer 顶部独立一行通栏（区别于 Footer 内部的行内状态文本）。
 * 文案：分别展示「待补全 OCR/封面等」的非视频缺口文件数与「待续跑长视频索引」的文件数。
 * 行为：
 *  - 立即补全：全部待补文件入队
 *  - 查看待补项：跳转工作目录设置 → 待补全文件 Tab
 *  - 知道了 / X：记录关闭，24 小时内即使有新文件进入待补也不再出现
 * 横幅自身不维护显隐；可见性由父级依据快照 recoverableCount > 0 判定。
 * 横幅负责在用户主动关闭时上报 dismiss（主进程记 24h 静默）并回调父级刷新快照。
 */
export interface EnvRecoveryBannerProps {
  workspaceId: number
  /** 待补非视频缺口文件数（OCR/封面/缩略图/内容等） */
  nonVideoCount: number
  /** 待续跑长视频索引文件数 */
  pendingVideoCount: number
  /** 关闭或触发操作后刷新运行时快照，使横幅按新计数显隐 */
  onRefresh: () => void
  /** 跳转到「待补全文件」设置页 */
  onOpenRecoveryQueue: () => void
  className?: string
}

export const EnvRecoveryBanner: React.FC<EnvRecoveryBannerProps> = ({
  workspaceId,
  nonVideoCount,
  pendingVideoCount,
  onRefresh,
  onOpenRecoveryQueue,
  className
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const [busy, setBusy] = useState(false)

  /** 组合文案：两类待补分别用大白话描述，缺一类则只显示存在的那类 */
  const buildText = useCallback((): string => {
    const parts: string[] = []
    if (nonVideoCount > 0) {
      parts.push(t('有 {count} 个文件待补全 OCR、封面等内容', { count: nonVideoCount }))
    }
    if (pendingVideoCount > 0) {
      parts.push(t('有 {count} 个文件待续跑长视频索引', { count: pendingVideoCount }))
    }
    return parts.join(t('，'))
  }, [nonVideoCount, pendingVideoCount, activeLanguage, t])

  const handleDismiss = useCallback(
    async (e?: React.MouseEvent) => {
      e?.stopPropagation()
      try {
        await dismissWorkspaceRecoveryBanner(workspaceId)
      } catch (err) {
        // 关闭失败不阻断 UI，但显式上报（严禁静默降级）
        console.warn('[EnvRecoveryBanner] 记录横幅关闭失败', err)
      }
      onRefresh()
    },
    [workspaceId, onRefresh]
  )

  const handleRecoverAll = useCallback(
    async (e?: React.MouseEvent) => {
      e?.stopPropagation()
      if (busy) return
      setBusy(true)
      try {
        const res = await enqueueWorkspaceRecoveryItems(workspaceId)
        if (res.success) {
          toast.success(
            t('已将 {count} 个文件加入补全队列，正在后台处理', {
              count: res.queued ?? nonVideoCount + pendingVideoCount
            })
          )
        } else {
          toast.error(res.error || t('补全触发失败，请稍后重试'))
        }
      } catch (err: any) {
        toast.error(err?.message || t('补全触发异常'))
      } finally {
        setBusy(false)
        onRefresh()
      }
    },
    [workspaceId, busy, nonVideoCount, pendingVideoCount, onRefresh]
  )

  const actions = useMemo<FooterNoticeBannerAction[]>(
    () => [
      {
        label: t('立即补全'),
        disabled: busy,
        onClick: handleRecoverAll
      },
      {
        label: t('查看待补项'),
        onMouseEnter: prefetchWorkspaceSettingsDialog,
        onFocus: prefetchWorkspaceSettingsDialog,
        onClick: e => {
          e.stopPropagation()
          onOpenRecoveryQueue()
        }
      }
    ],
    [busy, handleRecoverAll, onOpenRecoveryQueue, activeLanguage, t]
  )

  return (
    <FooterNoticeBanner
      testId="env-recovery-banner"
      message={buildText()}
      actions={actions}
      onDismiss={handleDismiss}
      className={className}
    />
  )
}

export default EnvRecoveryBanner
