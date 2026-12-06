import React, { useState, useEffect, useMemo } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs'
import { useVoerkaI18n } from '@voerkai18n/react'
import { t, i18nScope } from '@app/languages'
import {
  Check,
  Info,
  Flame as Firecores,
  ReceiptIndianRupee,
  Loader2,
  UserPlus,
  Gift,
  FolderPlus,
  Sparkles,
  Copy,
  Rocket,
  ExternalLink,
  ArrowRight,
  Lock,
  Unlock,
  Users,
  CheckCircle2,
  Trophy,
  Infinity as InfinityIcon,
  Zap,
  Crown,
  RotateCcw,
  SlidersHorizontal
} from 'lucide-react'
import { MaterialIcon, cn, formatPrice } from '../../lib/utils'
import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import {
  API_ERROR_CODES,
  encodeMachineIdToRef,
  formatDateTime,
  parseAdminAdjustAxes
} from '@firefly/shared'
import { toast } from '../common/Toast'
import { useTierStore } from '../../stores/tier-store'
import { useConfigStore } from '../../stores/config-store'
import { getFirecoreRules } from '../../constants/tier-rules'
import { UserTier, TierConstants } from '@firefly/types'
import { EmptyState } from '../common/EmptyState'
import { UpgradeAccountDialog } from './UpgradeAccountDialog'
import { translateApiError } from '../../constants/api-error-i18n'
import {
  openMarketingPricingUrl,
  getInviteLink,
  extractInvitationCodeInput
} from '../../lib/marketing-link'

interface FirecoresRulesDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  defaultTab?: string
}

export const FirecoresRulesDialog: React.FC<FirecoresRulesDialogProps> = ({
  open,
  onOpenChange,
  defaultTab
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const [machineId, setMachineId] = useState('')
  const [redeemCode, setRedeemCode] = useState('')
  const [isRedeeming, setIsRedeeming] = useState(false)
  const [hasCopied, setHasCopied] = useState(false)
  const [isUpgradeOpen, setIsUpgradeOpen] = useState(false)
  // 兑换无限额度：处理中状态
  const [isUnlocking, setIsUnlocking] = useState(false)
  // R-20：整店订阅改稳定细粒度 selector
  const counters = useTierStore(s => s.counters)
  const firecores = useTierStore(s => s.firecores) ?? 0
  const tier = useTierStore(s => s.tier)
  const subscription = useTierStore(s => s.subscription)
  const spendFirecores = useTierStore(s => s.spendFirecores)
  const refCode = useTierStore(s => s.refCode)
  const wasInvited = counters?.is_invited === 1

  const config = useConfigStore(state => state.config)
  const tierConstants: TierConstants = (config as any)?.TIER_CONSTANTS

  const inviteQuotaBonus = tierConstants?.inviteQuotaBonus || 500
  const inviteFirecoreReward = tierConstants?.inviteFirecoreReward || 100
  const inviteFirecoreRewardInvitee = tierConstants?.inviteFirecoreRewardInvitee || 50
  const unlockThreshold = tierConstants?.prices?.spend_unlock_analysis || 400

  // 邀请人数统计（按规范彻底收敛至 counters?.invitation_count，废弃 invite_count / invited_count）
  const invitedCount = Number(counters?.invitation_count || 0)

  // 萤火进度与刻度（目标按 400 萤火计算，每 100 萤火一个大刻度）
  const progressPercent = Math.min(
    100,
    Math.max(0, Math.round((firecores / unlockThreshold) * 100))
  )
  const neededFirecores = Math.max(0, unlockThreshold - firecores)

  // 是否为 Pro / 企业版且在有效期内：会员本身即享无限分析额度，视为「已解锁无限额度」
  const isActiveProOrEnterprise =
    (tier === UserTier.PRO || tier === UserTier.ENTERPRISE) &&
    subscription?.status === 'active' &&
    (!subscription?.expires_at || new Date(subscription.expires_at).getTime() >= Date.now())

  // 是否已真正解锁无限额度：仅依据已发放的权益或有效的 Pro/企业版会员，而非「萤火是否够兑换」
  const isUnlockedUnlimited =
    Boolean(counters?.unlimited_analysis_unlocked) || isActiveProOrEnterprise

  // 萤火是否足以兑换无限额度（只决定兑换按钮是否可点击，不代表已解锁）
  const canAffordUnlock = firecores >= unlockThreshold

  // getFirecoreRules 的返回类型（earn/spend 规则对象）
  type FirecoreRules = ReturnType<typeof getFirecoreRules>
  const rules: FirecoreRules = useMemo(() => {
    if (!open) return { earn: [], spend: [] } as FirecoreRules
    return getFirecoreRules(tierConstants?.prices || {})
  }, [open, tierConstants])

  // 注意：此 useEffect 必须位于任何条件 return 之前，以保持 hooks 调用顺序稳定
  useEffect(() => {
    if (!open) return
    window.electronAPI!.getMachineId().then(setMachineId)
    const state = useTierStore.getState()
    if (!state.refCode) {
      if (typeof state.syncFromCloud === 'function') {
        state.syncFromCloud().catch(() => {
          state.fetchProfile().catch(() => {})
        })
      } else {
        state.fetchProfile().catch(() => {})
      }
    }
  }, [open])

  if (!open) return null
  const inviteLink = getInviteLink(refCode)
  const text = inviteLink
    ? `${t('我发现一个超好用的开源免费AI工具"萤核智能文件夹"，一键整理乱七八糟的桌面、下载目录等、自然语言秒搜图文音视频内容，视频甚至可以定位到具体时间区间，AI自动分类/重命名/标签/描述/缩略图/归档/清理！利用本地AI能力保障隐私，无需显卡，低内存轻薄本也能高质量跑AI，创新虚拟目录整理技术保障文件安全，快来试试看吧！')}\n${inviteLink}`
    : ''
  const handleCopyLink = async () => {
    if (!inviteLink) return
    try {
      await navigator.clipboard.writeText(text)
      toast.success(t('邀请链接已复制'))
      // 复制成功反馈：按钮短暂切换为「已复制」
      setHasCopied(true)
      setTimeout(() => setHasCopied(false), 2000)
    } catch {
      toast.error(t('复制失败'))
    }
  }

  const handleRedeem = async () => {
    const input = redeemCode.trim()
    if (!input) return

    const code = extractInvitationCodeInput(input)
    if (!code) {
      toast.error(t('请输入有效的 8位或16位邀请码'))
      return
    }
    setIsRedeeming(true)
    try {
      const result = await window.electronAPI!.invitation.redeem(code)
      if (result.success) {
        toast.success(t('兑换成功！已增加 {amount} 个文件分析额度', { amount: inviteQuotaBonus }))
        setRedeemCode('')
      } else {
        const errMsg = translateApiError(
          (result as any).error_code || API_ERROR_CODES.UNKNOWN_ERROR,
          (result as any).params,
          t
        )
        toast.error(errMsg)
      }
    } catch {
      toast.error(translateApiError(API_ERROR_CODES.NETWORK_ERROR, undefined, t))
    } finally {
      setIsRedeeming(false)
    }
  }

  /**
   * 消耗萤火兑换私有目录无限分析额度
   * 原 UnlockPrivateQuotaModal 的内联实现：解锁后私有目录分析文件数量不再受限
   */
  const handleUnlockUnlimited = async () => {
    if (isUnlocking) return
    setIsUnlocking(true)
    try {
      const result = await spendFirecores(unlockThreshold, 'spend_unlock_analysis', {
        reference_type: 'analysis',
        reference_id: 'unlimited'
      })
      if (result.success) {
        // spendFirecores 内部已刷新额度与萤火余额
        toast.success(t('已解锁私有目录无限额度'))
      } else {
        toast.error(result.message || t('解锁失败'))
      }
    } catch {
      toast.error(t('解锁请求失败'))
    } finally {
      setIsUnlocking(false)
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          data-testid="firecores-rules-dialog"
          className="max-w-5xl max-h-[82vh] overflow-hidden flex flex-col mt-10"
        >
          <DialogHeader>
            <DialogTitle>{t('萤火规则')}</DialogTitle>
            <DialogDescription className="sr-only">
              {t('查看萤火获取途径、收支流水与目录额度解锁规则')}
            </DialogDescription>
          </DialogHeader>

          <Tabs
            key={defaultTab || 'spend'}
            defaultValue={defaultTab || 'spend'}
            className="flex-1 min-h-0 overflow-hidden flex flex-col"
          >
            <TabsList className="grid w-full grid-cols-3 h-10 p-1 shrink-0 bg-slate-200/75 dark:bg-muted/80 border border-border/70 rounded-xl gap-1">
              <TabsTrigger
                value="earn"
                title={t('收集萤火')}
                className="flex items-center justify-center gap-1.5 min-w-0 rounded-lg transition-all text-muted-foreground hover:text-foreground hover:bg-background/60 data-[state=active]:bg-white dark:data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm data-[state=active]:ring-1 data-[state=active]:ring-border/80"
              >
                <Firecores className="w-4 h-4 shrink-0 text-amber-500" />
                <span className="truncate min-w-0 text-xs sm:text-sm font-semibold">
                  {t('收集萤火')}
                </span>
              </TabsTrigger>
              <TabsTrigger
                value="consumption"
                title={t('收支流水')}
                className="flex items-center justify-center gap-1.5 min-w-0 rounded-lg transition-all text-muted-foreground hover:text-foreground hover:bg-background/60 data-[state=active]:bg-white dark:data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm data-[state=active]:ring-1 data-[state=active]:ring-border/80"
              >
                <ReceiptIndianRupee className="w-4 h-4 shrink-0 text-emerald-500" />
                <span className="truncate min-w-0 text-xs sm:text-sm font-semibold">
                  {t('收支流水')}
                </span>
              </TabsTrigger>
              <TabsTrigger
                value="spend"
                title={t('消费规则')}
                className="flex items-center justify-center gap-1.5 min-w-0 rounded-lg transition-all text-muted-foreground hover:text-foreground hover:bg-background/60 data-[state=active]:bg-white dark:data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm data-[state=active]:ring-1 data-[state=active]:ring-border/80"
              >
                <MaterialIcon icon="info" className="text-sm shrink-0 text-blue-500" />
                <span className="truncate min-w-0 text-xs sm:text-sm font-semibold">
                  {t('消费规则')}
                </span>
              </TabsTrigger>
            </TabsList>

            <TabsContent value="earn" className="flex-1 overflow-y-auto mt-4 pr-2">
              <div className="py-2 space-y-5">
                {/* 邀请好友里程碑 Stepper：形象表现 1~3 个好友及无限额度解锁，联动萤火刻度 */}
                <div className="relative overflow-hidden rounded-2xl border border-primary/25 bg-gradient-to-br from-primary/10 via-background to-card p-5 shadow-sm">
                  {/* 背景氛围晕染 */}
                  <div className="absolute -top-12 -right-12 w-44 h-44 bg-amber-500/10 dark:bg-amber-400/15 rounded-full blur-3xl pointer-events-none" />
                  <div className="absolute -bottom-10 -left-10 w-36 h-36 bg-primary/10 rounded-full blur-2xl pointer-events-none" />

                  {/* 标题 & 实时进度指示 */}
                  <div className="relative flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
                    <div className="flex items-center gap-3">
                      <div className="p-2.5 bg-primary/15 text-primary rounded-xl ring-4 ring-primary/5 shadow-inner">
                        <Trophy className="w-5 h-5" />
                      </div>
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="text-base font-black tracking-tight text-foreground">
                            {t('邀请好友，双方得奖 · 4位好友解锁无限额度')}
                          </h3>
                          {isUnlockedUnlimited ? (
                            <Badge className="bg-emerald-600/90 hover:bg-emerald-600 text-white text-[10px] px-2 py-0.2 shadow-sm font-bold">
                              <Unlock className="w-3 h-3 mr-1" />
                              {t('已解锁无限额度')}
                            </Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className="border-amber-500/40 text-amber-600 dark:text-amber-400 bg-amber-500/10 text-[10px] px-2 py-0.2 font-semibold"
                            >
                              <Zap className="w-3 h-3 mr-1 text-amber-500" />
                              {t('每100萤火进阶')}
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground font-medium mt-0.5">
                          {t(
                            '每邀请1人即赠 {firecores} 萤火 + {bonus} 额度，集齐 400 萤火可永久兑换无限额度',
                            {
                              firecores: inviteFirecoreReward,
                              bonus: inviteQuotaBonus
                            }
                          )}
                        </p>
                      </div>
                    </div>

                    {/* 联动当前萤火状态卡 */}
                    <div className="flex items-center gap-2 self-start sm:self-auto bg-background/80 dark:bg-background/50 backdrop-blur-md px-3 py-1.5 rounded-xl border border-border/80 shadow-sm shrink-0">
                      <Firecores className="w-4 h-4 text-amber-500 animate-pulse" />
                      <div className="text-xs">
                        <span className="text-muted-foreground">{t('当前拥有')} </span>
                        <span className="font-black text-amber-600 dark:text-amber-400 tabular-nums text-sm">
                          {firecores}
                        </span>
                        <span className="text-muted-foreground">
                          {' '}
                          / {unlockThreshold} {t('萤火')}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 萤火刻度与阶段轨道 (Scale & Progress Bar) */}
                  <div className="relative mb-6 pt-2 px-1">
                    <div className="relative h-2.5 w-full rounded-full bg-muted/90 overflow-hidden border border-border/50">
                      {/* 动态进度条 */}
                      <div
                        data-testid="firecores-progress-bar"
                        className="h-full bg-gradient-to-r from-primary via-amber-500 to-amber-400 transition-all duration-500 rounded-full relative"
                        style={{ width: `${progressPercent}%` }}
                      >
                        <div className="absolute right-0 top-0 bottom-0 w-2 bg-white/60 rounded-full blur-[1px]" />
                      </div>
                    </div>

                    {/* 进度刻度标记点 (0, 100, 200, 300, 400 萤火) */}
                    <div className="relative w-full flex justify-between mt-2 text-[10px] text-muted-foreground font-mono font-medium select-none">
                      <div className="flex flex-col items-center">
                        <span className="w-1.5 h-1.5 rounded-full bg-border -mt-3.5 mb-1" />
                        <span>0</span>
                      </div>
                      <div className="flex flex-col items-center">
                        <span
                          className={cn(
                            'w-1.5 h-1.5 rounded-full -mt-3.5 mb-1 transition-colors',
                            firecores >= 100 ? 'bg-amber-500 ring-2 ring-amber-500/20' : 'bg-border'
                          )}
                        />
                        <span
                          className={cn(
                            firecores >= 100 && 'text-amber-600 dark:text-amber-400 font-bold'
                          )}
                        >
                          100
                        </span>
                      </div>
                      <div className="flex flex-col items-center">
                        <span
                          className={cn(
                            'w-1.5 h-1.5 rounded-full -mt-3.5 mb-1 transition-colors',
                            firecores >= 200 ? 'bg-amber-500 ring-2 ring-amber-500/20' : 'bg-border'
                          )}
                        />
                        <span
                          className={cn(
                            firecores >= 200 && 'text-amber-600 dark:text-amber-400 font-bold'
                          )}
                        >
                          200
                        </span>
                      </div>
                      <div className="flex flex-col items-center">
                        <span
                          className={cn(
                            'w-1.5 h-1.5 rounded-full -mt-3.5 mb-1 transition-colors',
                            firecores >= 300 ? 'bg-amber-500 ring-2 ring-amber-500/20' : 'bg-border'
                          )}
                        />
                        <span
                          className={cn(
                            firecores >= 300 && 'text-amber-600 dark:text-amber-400 font-bold'
                          )}
                        >
                          300
                        </span>
                      </div>
                      <div className="flex flex-col items-center">
                        <span
                          className={cn(
                            'w-1.5 h-1.5 rounded-full -mt-3.5 mb-1 transition-colors',
                            firecores >= 400
                              ? 'bg-emerald-500 ring-2 ring-emerald-500/20'
                              : 'bg-border'
                          )}
                        />
                        <span
                          className={cn(
                            firecores >= 400 && 'text-emerald-600 dark:text-emerald-400 font-bold'
                          )}
                        >
                          400 ({t('解锁无限')})
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* 4 阶段 Stepper 步骤卡片 */}
                  <div className="relative grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {/* Step 1: 1位好友 / 100 萤火 */}
                    <div
                      className={cn(
                        'relative flex flex-col justify-between rounded-xl p-3.5 transition-all border backdrop-blur-sm',
                        firecores >= 100
                          ? 'bg-primary/[0.07] border-primary/40 shadow-sm'
                          : 'bg-background/60 border-border/70 opacity-90'
                      )}
                    >
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <span
                            className={cn(
                              'text-[11px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md flex items-center gap-1 i18n-expand-fit',
                              firecores >= 100
                                ? 'bg-primary text-primary-foreground'
                                : 'bg-muted text-muted-foreground'
                            )}
                          >
                            <span>Step 1</span>
                            <span>·</span>
                            <span>{t('第1位好友')}</span>
                          </span>
                          {firecores >= 100 && (
                            <span className="flex items-center gap-1 text-[11px] font-bold text-primary i18n-expand-fit">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              {t('达成')}
                            </span>
                          )}
                        </div>

                        <div className="space-y-1.5 my-1">
                          <div className="flex items-center gap-2 text-sm font-black text-foreground">
                            <Firecores className="w-4 h-4 text-amber-500 shrink-0" />
                            <span>
                              +{inviteFirecoreReward} {t('您获萤火')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                            <FolderPlus className="w-4 h-4 text-orange-500 shrink-0" />
                            <span>
                              +{inviteQuotaBonus} {t('双方各得额度')}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Step 2: 2位好友 / 200 萤火 */}
                    <div
                      className={cn(
                        'relative flex flex-col justify-between rounded-xl p-3.5 transition-all border backdrop-blur-sm',
                        firecores >= 200
                          ? 'bg-amber-500/[0.08] border-amber-500/40 shadow-sm'
                          : firecores >= 100
                            ? 'bg-background/80 border-primary/25 ring-1 ring-primary/20'
                            : 'bg-background/60 border-border/70 opacity-90'
                      )}
                    >
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <span
                            className={cn(
                              'text-[11px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md flex items-center gap-1 i18n-expand-fit',
                              firecores >= 200
                                ? 'bg-amber-500 text-white'
                                : 'bg-muted text-muted-foreground'
                            )}
                          >
                            <span>Step 2</span>
                            <span>·</span>
                            <span>{t('第2位好友')}</span>
                          </span>
                          {firecores >= 200 && (
                            <span className="flex items-center gap-1 text-[11px] font-bold text-amber-600 dark:text-amber-400 i18n-expand-fit">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              {t('达成')}
                            </span>
                          )}
                        </div>

                        <div className="space-y-1.5 my-1">
                          <div className="flex items-center gap-2 text-sm font-black text-foreground">
                            <Firecores className="w-4 h-4 text-amber-500 shrink-0" />
                            <span>
                              {t('累计')} +{inviteFirecoreReward * 2} {t('您获萤火')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                            <FolderPlus className="w-4 h-4 text-orange-500 shrink-0" />
                            <span>
                              {t('累计')} +{inviteQuotaBonus * 2} {t('双方各得额度')}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Step 3: 3位好友 / 300 萤火 */}
                    <div
                      className={cn(
                        'relative flex flex-col justify-between rounded-xl p-3.5 transition-all border backdrop-blur-sm',
                        firecores >= 300
                          ? 'bg-amber-500/[0.08] border-amber-500/40 shadow-sm'
                          : firecores >= 200
                            ? 'bg-background/80 border-primary/25 ring-1 ring-primary/20'
                            : 'bg-background/60 border-border/70 opacity-90'
                      )}
                    >
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <span
                            className={cn(
                              'text-[11px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md flex items-center gap-1 i18n-expand-fit',
                              firecores >= 300
                                ? 'bg-amber-500 text-white'
                                : 'bg-muted text-muted-foreground'
                            )}
                          >
                            <span>Step 3</span>
                            <span>·</span>
                            <span>{t('第3位好友')}</span>
                          </span>
                          {firecores >= 300 && (
                            <span className="flex items-center gap-1 text-[11px] font-bold text-amber-600 dark:text-amber-400 i18n-expand-fit">
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                              {t('达成')}
                            </span>
                          )}
                        </div>

                        <div className="space-y-1.5 my-1">
                          <div className="flex items-center gap-2 text-sm font-black text-foreground">
                            <Firecores className="w-4 h-4 text-amber-500 shrink-0" />
                            <span>
                              {t('累计')} +{inviteFirecoreReward * 3} {t('您获萤火')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 text-xs font-semibold text-muted-foreground">
                            <FolderPlus className="w-4 h-4 text-orange-500 shrink-0" />
                            <span>
                              {t('累计')} +{inviteQuotaBonus * 3} {t('双方各得额度')}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Step 4: 4位好友 / 400 萤火 · 终极无限大奖 */}
                    <div
                      className={cn(
                        'relative flex flex-col justify-between rounded-xl p-3.5 transition-all border backdrop-blur-sm overflow-hidden',
                        firecores >= unlockThreshold || isUnlockedUnlimited
                          ? 'bg-gradient-to-br from-emerald-500/15 via-emerald-500/5 to-transparent border-emerald-500/50 shadow-md ring-1 ring-emerald-500/30'
                          : 'bg-gradient-to-br from-amber-500/[0.1] via-background to-card border-amber-500/40 shadow-xs'
                      )}
                    >
                      {/* 右上角光晕与无限角标 */}
                      <div className="absolute top-0 right-0 w-20 h-20 bg-amber-500/15 rounded-full blur-xl pointer-events-none" />

                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                          <span
                            className={cn(
                              'text-[11px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md flex items-center gap-1 shadow-sm i18n-expand-fit',
                              firecores >= unlockThreshold || isUnlockedUnlimited
                                ? 'bg-emerald-600 text-white'
                                : 'bg-gradient-to-r from-amber-500 to-amber-600 text-white'
                            )}
                          >
                            <span>Step 4</span>
                            <span>·</span>
                            <span>{t('第4位好友')}</span>
                          </span>
                          {(firecores >= unlockThreshold || isUnlockedUnlimited) && (
                            <span className="flex items-center gap-1 text-xs font-black text-emerald-600 dark:text-emerald-400 i18n-expand-fit">
                              <Unlock className="w-3.5 h-3.5 shrink-0" />
                              {t('终极大奖')}
                            </span>
                          )}
                        </div>

                        {/* 立即兑换 CTA：直接消耗萤火兑换私有目录无限额度 */}
                        {isUnlockedUnlimited ? (
                          <div
                            data-testid="unlocked-unlimited-badge"
                            className="mt-2.5 w-full flex items-center justify-center gap-1.5 text-xs font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 rounded-xl py-2"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            {t('已解锁无限额度')}
                          </div>
                        ) : (
                          <div className="mt-5 space-y-2">
                            <Button
                              size="sm"
                              data-testid="unlock-unlimited-btn"
                              onClick={handleUnlockUnlimited}
                              disabled={!canAffordUnlock || isUnlocking}
                              title={
                                canAffordUnlock
                                  ? t('消耗 {cost} 萤火，永久解锁私有目录无限分析额度', {
                                      cost: unlockThreshold
                                    })
                                  : t('可购买最小萤火包补齐', {
                                      needed: neededFirecores
                                    })
                              }
                              className={cn(
                                'w-full font-bold shadow-sm flex items-center justify-center gap-1.5 transition-all',
                                canAffordUnlock
                                  ? 'bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white hover:scale-[1.02] active:scale-95'
                                  : 'opacity-50 cursor-not-allowed text-white bg-gradient-to-r from-amber-500 to-amber-600'
                              )}
                            >
                              <Unlock className="w-3.5 h-3.5" />
                              <span>
                                {isUnlocking
                                  ? t('处理中...')
                                  : canAffordUnlock
                                    ? t('兑换无限额度（{cost} 萤火）', { cost: unlockThreshold })
                                    : t('还需 {needed} 萤火可兑换', { needed: neededFirecores })}
                              </span>
                            </Button>

                            {!canAffordUnlock && (
                              <div className="text-[11px] text-center text-muted-foreground flex items-center justify-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => openMarketingPricingUrl('buy_firecores')}
                                  className="text-amber-600 dark:text-amber-400 font-bold hover:underline inline-flex items-center"
                                >
                                  {t('可购买最小萤火包补齐')}
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* 通栏醒目解释：好友亦得奖与双向互惠特权横幅 */}
                  <div className="relative mt-3.5 overflow-hidden rounded-xl border border-emerald-500/30 bg-gradient-to-r from-emerald-500/15 via-emerald-500/5 to-transparent p-3 sm:px-4 sm:py-3 flex items-center justify-between gap-3 shadow-xs">
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-lg bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 shadow-inner">
                        <Gift className="w-4 h-4 animate-bounce" />
                      </div>
                      <div className="text-xs leading-relaxed">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-black text-emerald-800 dark:text-emerald-200 text-sm">
                            {t('好友亦享专属福利')}
                          </span>
                          <Badge className="bg-emerald-600 hover:bg-emerald-600 text-white text-[10px] font-bold px-2 py-0 border-0">
                            {t('双方均有奖')}
                          </Badge>
                        </div>
                        <p className="text-muted-foreground mt-0.5">
                          {t('好友使用您的邀请码或链接，好友立得 ')}
                          <span className="font-black text-emerald-600 dark:text-emerald-400 text-xs">
                            +{inviteFirecoreRewardInvitee} {t('萤火')}
                          </span>
                          {t('，且双方立即各获 ')}
                          <span className="font-bold text-foreground text-xs">
                            +{inviteQuotaBonus} {t('私有目录文件分析额度')}
                          </span>
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* 主操作：分享邀请链接 */}
                <div className="rounded-2xl border border-border/60 bg-card p-4 space-y-3 shadow-sm">
                  {/* 完整推荐语与链接预览区域 */}
                  <div className="relative rounded-xl border border-border/80 bg-muted/40 p-3.5">
                    {inviteLink ? (
                      <p className="text-foreground text-sm sm:text-[15px] leading-snug select-all whitespace-pre-wrap font-medium">
                        {text}
                      </p>
                    ) : (
                      <p className="text-muted-foreground text-sm leading-relaxed">
                        {t('完成账号登录与设备绑定后，即可生成您的专属邀请链接')}
                      </p>
                    )}
                  </div>

                  {/* 标题（左对齐）与复制按钮（右对齐）在同一排 */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-0.5">
                    <div className="flex items-center gap-2">
                      <MaterialIcon icon="share" className="text-primary text-lg" />
                      <h3 className="text-sm font-black tracking-tight text-foreground">
                        {t('分享您的专属邀请链接')}
                      </h3>
                      <span className="text-[11px] text-muted-foreground hidden sm:inline">
                        ({t('可直接复制上方文案发送给好友')})
                      </span>
                    </div>

                    <Button
                      size="sm"
                      onClick={handleCopyLink}
                      disabled={!inviteLink}
                      className={`h-9 px-4 transition-all shadow-xs gap-1.5 font-bold shrink-0 self-end sm:self-auto ${hasCopied ? 'bg-green-600 hover:bg-green-600' : ''}`}
                    >
                      {hasCopied ? (
                        <>
                          <Check className="w-4 h-4" />
                          <span>{t('已复制全文')}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4" />
                          <span>{t('复制推荐语与链接')}</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>

                {/* 次操作：我有邀请码 */}
                {!wasInvited && (
                  <div className="rounded-2xl border border-dashed border-orange-500/30 bg-orange-500/[0.03] p-4 space-y-3">
                    <div className="flex items-center gap-2">
                      <MaterialIcon
                        icon="confirmation_number"
                        className="text-orange-500 text-lg"
                      />
                      <h3 className="text-sm font-black tracking-tight">
                        {t('我有邀请码 / 邀请链接')}
                      </h3>
                    </div>
                    <div className="flex gap-2">
                      <Input
                        placeholder={t('8位或16位邀请码或邀请链接')}
                        value={redeemCode}
                        onChange={e => setRedeemCode(e.target.value)}
                        className="flex-1 font-mono"
                      />
                      <Button
                        variant="outline"
                        onClick={handleRedeem}
                        disabled={isRedeeming || !redeemCode.trim()}
                        className="shrink-0 border-orange-500/60 text-orange-600 hover:bg-orange-50 hover:border-orange-500"
                      >
                        {isRedeeming ? (
                          <MaterialIcon icon="sync" className="animate-spin mr-1" />
                        ) : null}
                        {t('立即领取')}
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      {t(
                        '如果您知道他人的邀请码或链接，输入后双方均可立即获取 {bonus} 个分析额度奖励，您还能获得 {firecores} 萤火。',
                        { bonus: inviteQuotaBonus, firecores: inviteFirecoreRewardInvitee }
                      )}
                    </p>
                  </div>
                )}

                {/* 底部按需充值优化入口：高质感卡片与充值引导 */}
                <div className="relative overflow-hidden rounded-2xl border border-amber-500/30 bg-gradient-to-r from-amber-500/15 via-primary/10 to-background p-5 shadow-sm transition-all hover:border-amber-500/50">
                  <div className="absolute -right-8 -top-8 w-32 h-32 bg-amber-500/15 rounded-full blur-2xl pointer-events-none" />

                  <div className="relative flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                    <div className="flex items-start sm:items-center gap-3.5">
                      <div className="p-3 bg-gradient-to-br from-amber-500/20 to-amber-600/10 text-amber-500 rounded-2xl ring-1 ring-amber-500/30 shadow-inner shrink-0">
                        <Firecores className="w-6 h-6 animate-pulse" />
                      </div>
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-black text-foreground tracking-tight">
                            {t('需要更多萤火？支持按需随心充值')}
                          </span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/25">
                            {t('永久有效 · 即买即用')}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground leading-relaxed">
                          {t(
                            '无需订阅即可按需选购萤火点数加油包，支持随时兑换槽位与更多高阶功能。'
                          )}
                        </p>
                      </div>
                    </div>

                    <Button
                      size="sm"
                      className="shrink-0 font-bold shadow-md bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white flex items-center gap-1.5 px-4 h-9 transition-all hover:scale-[1.02] active:scale-95"
                      onClick={() => openMarketingPricingUrl('buy_firecores')}
                    >
                      <span>{t('前往购买萤火')}</span>
                      <ArrowRight className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="spend" className="flex-1 overflow-y-auto mt-4 pr-2">
              <div className="space-y-4">
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-sm text-left">
                    <thead className="bg-muted text-muted-foreground font-medium">
                      <tr>
                        <th className="px-4 py-3">{t('操作类型')}</th>
                        <th className="px-4 py-3">{t('免费版')}</th>
                        <th className="px-4 py-3 text-amber-600">{t('专业版')}</th>
                        <th className="px-4 py-3 text-purple-600">{t('企业版')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {rules.spend.map(rule => (
                        <tr key={rule.operation} className="hover:bg-muted/30 transition-colors">
                          <td className="px-4 py-3">
                            <div className="font-medium">
                              {rule.description}
                              {rule.isPermanent && (
                                <span className="text-[10px] bg-primary/10 text-primary px-1 rounded">
                                  {t('永久')}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-4 py-3 tabular-nums">
                            {rule.freePrice > 0 ? (
                              <span>
                                {rule.freePrice} {t('萤火')}
                              </span>
                            ) : (
                              <span className="text-green-600 font-medium">{t('免费')}</span>
                            )}
                          </td>
                          <td className="px-4 py-3 tabular-nums font-medium text-amber-600">
                            {rule.proPrice > 0 ? (
                              <span>
                                {rule.proPrice} {t('萤火')}
                              </span>
                            ) : (
                              <div className="flex items-center gap-1 text-green-600">
                                <Check className="w-4 h-4" />
                                <span>{t('免费')}</span>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 tabular-nums font-medium text-purple-600">
                            {rule.enterprisePrice > 0 ? (
                              <span>
                                {rule.enterprisePrice} {t('萤火')}
                              </span>
                            ) : (
                              <div className="flex items-center gap-1 text-green-600">
                                <Check className="w-4 h-4" />
                                <span>{t('免费')}</span>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg flex gap-3 text-xs text-blue-700 dark:text-blue-300">
                  <Info className="w-4 h-4 flex-shrink-0" />
                  <p>{t('萤火消费遵循"先扣除、后使用"的原则。部分功能解锁后永久有效')}</p>
                </div>
              </div>
            </TabsContent>

            <TabsContent
              value="consumption"
              className="flex-1 overflow-y-auto mt-4 pr-2 flex flex-col"
            >
              <ConsumptionDetailTab />
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>
      <UpgradeAccountDialog
        open={isUpgradeOpen}
        onOpenChange={open => {
          setIsUpgradeOpen(open)
        }}
      />
    </>
  )
}

/**
 * 收支流水 Tab 内容
 * 展示用户的萤火收入与支出记录，切到该 Tab 时自动拉取最新数据
 */
const ConsumptionDetailTab: React.FC = () => {
  // R-20：整店订阅改稳定细粒度 selector
  const consumptionDetails = useTierStore(s => s.consumptionDetails)
  const fetchConsumptionDetails = useTierStore(s => s.fetchConsumptionDetails)
  const isConsumptionLoading = useTierStore(s => s.isConsumptionLoading)
  const subscription = useTierStore(s => s.subscription)

  useEffect(() => {
    fetchConsumptionDetails()
    // 打开流水页面时从云端同步等级数据。
    // 注意：syncFromCloud 内部会广播 profileChanged 事件（App 侧监听后刷新 Profile），
    // 此处严禁再手动 fetchProfile，否则全局 isLoading 反复翻转会让本页多次闪动。
    // 严禁在此检查授权或派发 app:unauthorized：App 侧 handleManualUnauthorized 收到该事件
    // 会执行 window.location.reload()，导致刚展示的流水与弹层被整页重载冲掉（白屏 + 弹层丢失）。
    // 授权失效统一由 App 层 license.onUnauthorized / onStatusChanged 权威监听处理。
    if (window.electronAPI?.userTier?.syncFromCloud) {
      window.electronAPI.userTier.syncFromCloud().catch(error => {
        console.error('Failed to sync user tier from cloud:', error)
      })
    }
  }, [fetchConsumptionDetails])

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'completed':
        return 'bg-green-500/10 text-green-500 border-green-500/20'
      case 'pending':
        return 'bg-yellow-500/10 text-yellow-500 border-yellow-500/20'
      case 'failed':
        return 'bg-red-500/10 text-red-500 border-red-500/20'
      case 'syncing':
        return 'bg-blue-500/10 text-blue-500 border-blue-500/20'
      default:
        return 'bg-gray-500/10 text-gray-500 border-gray-500/20'
    }
  }

  const getStatusLabel = (status: string) => {
    switch (status) {
      case 'completed':
        return t('已完成')
      case 'pending':
        return t('待同步')
      case 'failed':
        return t('失败')
      case 'syncing':
        return t('同步中')
      default:
        return status
    }
  }

  const getTypeLabel = (type: string, metadata?: Record<string, any> | null) => {
    const actionType = typeof metadata?.action_type === 'string' ? metadata.action_type.trim() : ''
    const resolvedType =
      actionType && (type === 'consume' || type === 'exchange') ? actionType : type

    switch (resolvedType) {
      case 'upgrade':
        return t('开通/续费会员')
      case 'purchase':
      case 'purchase_firecores':
        return t('充值萤火点数')
      case 'creem_purchase':
        return t('在线购买')
      case 'payment_income':
        return t('支付入账')
      case 'welcome_grant':
        return t('首次使用，欢迎赠送')
      case 'invite_reward':
      case 'invitation_earn':
        return t('邀请奖励')
      case 'invitation_receive':
        return t('被邀请奖励')
      case 'spend_unlock_analysis':
        return t('解锁私有目录无限分析额度')
      case 'spend_extra_private_dir_slot':
        return t('购买私有目录')
      case 'spend_extra_speedy_dir_slot':
        return t('购买极速目录')
      case 'spend_extra_vdir_slot':
        return t('购买虚拟目录')
      case 'spend_access_vdir':
        return t('开通虚拟目录访问权限')
      case 'spend_export_vdir':
        return t('导出虚拟目录')
      case 'spend_export_rdir':
        return t('导出真实目录')
      case 'spend_download_file':
        return t('下载文件')
      case 'spend_cloud_decompress':
        return t('云解压')
      case 'spend_get_password':
        return t('获取密码')
      case 'spend_regenerate_vdir':
        return t('重新生成虚拟目录')
      case 'spend_device_slot_addon':
        return t('购买额外设备名额')
      case 'analyze_file':
      case 'spend_file_analysis':
      case 'spend_ai_analysis':
        return t('智能分析文件')
      case 'analyze_query':
        return t('智能检索分析')
      case 'consume':
        return t('萤火消费')
      case 'exchange':
        return t('权益兑换')
      case 'upload_earn':
        return t('上传收益')
      case 'commission':
        return t('推广佣金')
      case 'refund':
        return t('交易退款')
      case 'refund_firecores':
        return t('萤火充值退款')
      case 'refund_subscription':
        return t('会员订阅退款')
      case 'admin_adjust':
        return t('管理员调整')
      case 'v3_migration':
        return t('历史余额迁移')
      case 'migration_opening_adjustment':
        return t('历史余额校准')
      default:
        return resolvedType
    }
  }

  const formatPeriodLabel = (unit?: string, count?: number) => {
    const periodCount = count || 1
    if (unit === 'lifetime') {
      return t('终身')
    }
    if (unit === 'yearly' || unit === 'year') {
      return `${t('年付')} (${periodCount}${t('年')})`
    }
    if (unit === 'quarterly' || unit === 'quarter') {
      return `${t('季付')} (${periodCount * 3}${t('个月')})`
    }
    if (unit === 'half_year' || unit === 'half_yearly') {
      return `${t('半年付')} (${periodCount * 6}${t('个月')})`
    }
    if (unit === 'week') {
      return `${periodCount}${t('周')}`
    }
    if (unit === 'day') {
      return `${periodCount}${t('天')}`
    }
    if (unit === 'minute') {
      return `${periodCount}${t('分钟')}`
    }
    return `${t('月付')} (${periodCount}${t('个月')})`
  }

  const getTierDisplayName = (tier?: string) => {
    switch (tier?.toLowerCase()) {
      case 'free':
        return t('免费版')
      case 'pro':
        return t('Pro 专业版')
      case 'enterprise':
        return t('企业版')
      case 'agent':
        return t('代理商版')
      default:
        return tier || ''
    }
  }

  const getEntitlementDisplayName = (entitlementType: string) => {
    switch (entitlementType) {
      case 'extra_private_dir_slot':
        return t('额外私有目录名额')
      case 'extra_speedy_dir_slot':
        return t('额外极速目录名额')
      case 'extra_vdir_slot':
        return t('额外虚拟目录名额')
      case 'unlock_private_dir_analysis':
      case 'unlimited_analysis':
        return t('私有目录无限分析额度')
      case 'access_vdir':
        return t('虚拟目录访问权限')
      case 'device_slot_addon':
        return t('额外设备名额')
      case 'enterprise_device_license':
        return t('企业版设备授权')
      default:
        return entitlementType
    }
  }

  const getAdminReasonDisplayText = (
    defaultReasonKey: string | null,
    rawReason: string | null
  ): string | null => {
    switch (defaultReasonKey) {
      case 'basic_settings_save':
        return t('后台账号权益调整')
      case 'income_adjustment':
        return t('后台人工入账调整')
      case 'enterprise_license_income':
      case 'enterprise_license_manual':
        return t('后台企业版授权调整')
      case 'entitlement_add':
        return t('后台新增专属权益')
      case 'entitlement_remove':
        return t('后台移除专属权益')
      case 'agent_renewal':
        return t('后台代理商续期')
      case 'offline_license_sync':
        return t('离线授权同步')
      case 'admin_adjust':
        return null
      default:
        return rawReason
    }
  }

  return (
    <div className="relative flex-1 flex flex-col p-1">
      {/* 非空列表的加载态：顶部通栏流光条（不遮挡内容、不改变高度），避免刷新期间再回退到骨架造成闪动 */}
      {consumptionDetails.length > 0 && isConsumptionLoading && (
        <div
          data-testid="consumption-loading-bar"
          className="absolute top-0 inset-x-0 h-[2px] z-10 overflow-hidden pointer-events-none bg-primary/10"
        >
          <div className="h-full w-full bg-gradient-to-r from-transparent via-primary to-transparent animate-indeterminate-bar" />
        </div>
      )}

      {/* 已有数据时保持列表常显（stale-while-revalidate），仅首屏完全无数据才展示加载骨架 */}
      {consumptionDetails.length === 0 && isConsumptionLoading ? (
        <div className="flex flex-col items-center justify-center py-20 gap-3">
          <Loader2 className="w-8 h-8 animate-spin text-primary/50" />
          <p className="text-sm font-bold text-muted-foreground">{t('正在加载收支流水...')}</p>
        </div>
      ) : consumptionDetails.length > 0 ? (
        <div className="space-y-3">
          {[...consumptionDetails]
            .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime())
            .map((item: any, index: number) => {
              const isAdminAdjust = item.type === 'admin_adjust'
              const adminAxes = isAdminAdjust ? parseAdminAdjustAxes(item) : null
              const incomeOp = item.metadata?.income_operation || {}

              const isUpgrade =
                !isAdminAdjust &&
                incomeOp.tier?.toLowerCase() !== 'free' &&
                (item.type === 'upgrade' ||
                  incomeOp.type === 'upgrade' ||
                  item.metadata?.type === 'upgrade')

              const isPurchaseFirecores =
                !isAdminAdjust &&
                (item.type === 'purchase_firecores' ||
                  item.type === 'purchase' ||
                  incomeOp.type === 'purchase_firecores')

              const isRefund =
                item.type === 'refund_firecores' ||
                item.type === 'refund_subscription' ||
                String(item.type).startsWith('refund')

              const isFirecoresRefund =
                item.type === 'refund_firecores' ||
                (isRefund &&
                  (item.metadata?.target_tier === 'firecores' ||
                    item.metadata?.extra?.creem_data?.checkout?.metadata?.tier === 'firecores' ||
                    item.metadata?.extra?.creem_data?.order?.metadata?.tier === 'firecores' ||
                    item.metadata?.extra?.raw_metadata?.tier === 'firecores'))

              const isSubscriptionRefund =
                isRefund &&
                !isFirecoresRefund &&
                (item.type === 'refund_subscription' ||
                  item.metadata?.target_tier === 'pro' ||
                  item.metadata?.target_tier === 'enterprise')

              const isIncome = item.firecores > 0
              const isZero = item.firecores === 0

              const orderId =
                item.metadata?.order_id ||
                item.metadata?.extra?.order_id ||
                item.metadata?.extra?.creem_order_id ||
                ''

              // 会员有效期优先从流水读取，仅非管理员调整的付费升级兜底读取当前订阅
              const expiresAt =
                item.metadata?.expires_at ||
                incomeOp.expires_at ||
                (isUpgrade && subscription?.status === 'active' ? subscription?.expires_at : null)

              const adminTitle = adminAxes
                ? adminAxes.tierAxis && adminAxes.firecoresAxis
                  ? t('管理员调整套餐与萤火')
                  : adminAxes.tierAxis
                    ? adminAxes.tierAxis.kind === 'downgrade_to_free'
                      ? t('管理员调整套餐为免费版')
                      : adminAxes.tierAxis.kind === 'cancel_agent_to_pro'
                        ? t('代理资格变更')
                        : t('管理员调整套餐')
                    : adminAxes.entitlementAxis
                      ? adminAxes.entitlementAxis.action === 'add'
                        ? t('管理员添加权益')
                        : t('管理员移除权益')
                      : adminAxes.firecoresAxis
                        ? t('管理员调整萤火')
                        : t('管理员调整')
                : ''

              const adminReasonText = adminAxes
                ? getAdminReasonDisplayText(adminAxes.defaultReasonKey, adminAxes.adminReason)
                : null

              return (
                <div
                  key={item.id || `${item.type}_${item.time}_${index}`}
                  className={`flex items-center justify-between p-4 rounded-2xl border transition-colors group ${
                    isAdminAdjust
                      ? 'bg-orange-500/[0.04] border-orange-500/20 hover:bg-orange-500/[0.08]'
                      : isUpgrade
                        ? 'bg-amber-500/[0.04] border-amber-500/25 hover:bg-amber-500/[0.08]'
                        : isRefund
                          ? 'bg-rose-500/[0.04] border-rose-500/25 hover:bg-rose-500/[0.08]'
                          : isIncome
                            ? 'bg-green-500/[0.03] border-green-500/15 hover:bg-green-500/[0.06]'
                            : 'bg-muted/30 border-border/40 hover:bg-muted/50'
                  }`}
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 shadow-xs ${
                        isAdminAdjust
                          ? 'bg-orange-500/15 text-orange-600 dark:text-orange-400 ring-1 ring-orange-500/25'
                          : isUpgrade
                            ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 ring-1 ring-amber-500/30'
                            : isRefund
                              ? 'bg-rose-500/15 text-rose-600 dark:text-rose-400 ring-1 ring-rose-500/30'
                              : isIncome
                                ? 'bg-green-500/15 text-green-600'
                                : isZero
                                  ? 'bg-muted text-muted-foreground'
                                  : 'bg-red-500/10 text-red-500'
                      }`}
                    >
                      {isAdminAdjust ? (
                        <SlidersHorizontal className="w-4 h-4" />
                      ) : isUpgrade ? (
                        <Crown className="w-5 h-5 animate-pulse" />
                      ) : isRefund ? (
                        <RotateCcw className="w-4 h-4" />
                      ) : isIncome ? (
                        <span className="text-base font-black">+</span>
                      ) : isZero ? (
                        <span className="text-xs font-black">●</span>
                      ) : (
                        <span className="text-base font-black">-</span>
                      )}
                    </div>

                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-black tracking-tight text-foreground">
                          {isAdminAdjust
                            ? adminTitle
                            : isUpgrade
                              ? incomeOp.tier?.toUpperCase() === 'ENTERPRISE'
                                ? t('开通企业版')
                                : t('开通 Pro 专业版')
                              : isFirecoresRefund
                                ? t('萤火充值退款')
                                : isSubscriptionRefund
                                  ? t('会员订阅退款')
                                  : getTypeLabel(item.type, item.metadata)}
                        </span>
                        {isAdminAdjust && adminAxes?.tierAxis && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-black px-1.5 py-0 h-4 rounded-md border-orange-500/30 bg-orange-500/10 text-orange-600 dark:text-orange-400"
                          >
                            {getTierDisplayName(
                              adminAxes.tierAxis.grantedTier || adminAxes.tierAxis.afterTier
                            )}
                          </Badge>
                        )}
                        {isUpgrade && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-black px-1.5 py-0 h-4 rounded-md border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                          >
                            {incomeOp.tier?.toUpperCase() === 'ENTERPRISE'
                              ? 'Enterprise'
                              : 'PRO VIP'}
                          </Badge>
                        )}
                        {isRefund && (
                          <Badge
                            variant="outline"
                            className="text-[10px] font-black px-1.5 py-0 h-4 rounded-md border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                          >
                            {t('已退款')}
                          </Badge>
                        )}
                      </div>

                      {/* 丰富详细的操作详情 */}
                      {(isAdminAdjust ||
                        isUpgrade ||
                        isPurchaseFirecores ||
                        isRefund ||
                        incomeOp.type) && (
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-bold text-muted-foreground/90">
                          {isAdminAdjust && adminAxes && (
                            <>
                              {adminAxes.tierAxis && (
                                <>
                                  <span>
                                    {adminAxes.tierAxis.beforeTier &&
                                    adminAxes.tierAxis.beforeTier !== adminAxes.tierAxis.afterTier
                                      ? `${getTierDisplayName(adminAxes.tierAxis.beforeTier)} → ${getTierDisplayName(adminAxes.tierAxis.afterTier)}`
                                      : getTierDisplayName(
                                          adminAxes.tierAxis.grantedTier ||
                                            adminAxes.tierAxis.afterTier
                                        )}
                                  </span>
                                  {adminAxes.tierAxis.isLifetime ? (
                                    <span className="text-amber-600 dark:text-amber-400/90 font-medium">
                                      {t('终身')}
                                    </span>
                                  ) : adminAxes.tierAxis.expiresAt ? (
                                    <span className="text-amber-600 dark:text-amber-400/90 font-medium">
                                      {t('有效期至: {date}', {
                                        date: formatDateTime(adminAxes.tierAxis.expiresAt, {
                                          showSeconds: false
                                        })
                                      })}
                                    </span>
                                  ) : adminAxes.tierAxis.periodUnit ? (
                                    <span>
                                      {formatPeriodLabel(
                                        adminAxes.tierAxis.periodUnit,
                                        adminAxes.tierAxis.periodCount
                                      )}
                                    </span>
                                  ) : null}
                                  {adminAxes.tierAxis.enterpriseDeviceCount != null &&
                                    adminAxes.tierAxis.enterpriseDeviceCount > 0 && (
                                      <span>
                                        {t('授权设备数')}:{' '}
                                        {adminAxes.tierAxis.enterpriseDeviceCount}
                                      </span>
                                    )}
                                </>
                              )}
                              {adminAxes.entitlementAxis && (
                                <span>
                                  {adminAxes.entitlementAxis.action === 'add'
                                    ? t('新增权益')
                                    : t('移除权益')}
                                  :{' '}
                                  {getEntitlementDisplayName(
                                    adminAxes.entitlementAxis.entitlementType
                                  )}
                                </span>
                              )}
                              {adminReasonText && (
                                <span className="text-muted-foreground/80 font-medium">
                                  {adminReasonText}
                                </span>
                              )}
                            </>
                          )}

                          {isUpgrade && (
                            <>
                              <span>
                                {formatPeriodLabel(incomeOp.period_unit, incomeOp.period_count)}
                              </span>
                              {incomeOp.quantity && incomeOp.quantity > 1 && (
                                <span>x{incomeOp.quantity}</span>
                              )}
                              {((incomeOp.amount != null && incomeOp.amount > 0) ||
                                (item.metadata?.amount != null && item.metadata.amount > 0)) && (
                                <span className="text-foreground/90">
                                  {formatPrice({
                                    currency: incomeOp.currency || item.metadata?.currency || 'USD',
                                    amount:
                                      incomeOp.amount != null && incomeOp.amount > 0
                                        ? incomeOp.amount
                                        : item.metadata.amount
                                  })}
                                </span>
                              )}
                              {expiresAt && (
                                <span className="text-amber-600 dark:text-amber-400/90 font-medium">
                                  {t('有效期至: {date}', {
                                    date: formatDateTime(expiresAt, { showSeconds: false })
                                  })}
                                </span>
                              )}
                            </>
                          )}

                          {isPurchaseFirecores && (
                            <>
                              <span>{t('点数入账')}</span>
                              {incomeOp.firecores && (
                                <span>
                                  +{incomeOp.firecores} {t('萤火')}
                                </span>
                              )}
                              {incomeOp.amount != null && incomeOp.amount > 0 && (
                                <span>
                                  {formatPrice({
                                    currency: incomeOp.currency || 'CNY',
                                    amount: incomeOp.amount
                                  })}
                                </span>
                              )}
                            </>
                          )}

                          {isRefund && (
                            <>
                              {item.metadata?.refund_amount != null &&
                                item.metadata.refund_amount > 0 && (
                                  <span className="text-rose-600 dark:text-rose-400 font-medium">
                                    {t('退款金额')}:{' '}
                                    {formatPrice({
                                      currency: item.metadata?.currency || 'USD',
                                      amount:
                                        item.metadata.refund_amount > 10000 &&
                                        item.metadata.refund_amount % 100 === 0
                                          ? item.metadata.refund_amount / 100
                                          : item.metadata.refund_amount
                                    })}
                                  </span>
                                )}
                              {isSubscriptionRefund && (
                                <>
                                  <span className="text-rose-600 dark:text-rose-400/90 font-medium">
                                    {t('扣减时长')}: -
                                    {formatPeriodLabel(
                                      item.metadata?.period_unit || 'monthly',
                                      item.metadata?.period_count || 1
                                    )}
                                  </span>
                                  {item.metadata?.new_expires && (
                                    <span className="text-amber-600/90 dark:text-amber-400/90 font-medium">
                                      {t('有效期至: {date}', {
                                        date: formatDateTime(item.metadata.new_expires, {
                                          showSeconds: false
                                        })
                                      })}
                                    </span>
                                  )}
                                </>
                              )}
                              {item.firecores < 0 && (
                                <span className="text-rose-600 dark:text-rose-400/90">
                                  {t('扣减点数')}: {item.firecores} {t('萤火')}
                                </span>
                              )}
                            </>
                          )}

                          {orderId && (
                            <span
                              onClick={e => {
                                e.stopPropagation()
                                navigator.clipboard.writeText(orderId)
                                toast.success(t('订单号已复制'))
                              }}
                              title={t('点击复制订单号: {orderId}', { orderId })}
                              className="text-muted-foreground/60 hover:text-foreground text-[10px] font-mono transition-colors cursor-pointer inline-flex items-center gap-1 select-all"
                            >
                              <span>
                                {t('订单')}: {orderId}
                              </span>
                              <Copy className="w-2.5 h-2.5 opacity-50 hover:opacity-100" />
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex items-center gap-2.5 text-[11px] font-bold text-muted-foreground">
                        <span>{formatDateTime(item.time, { showSeconds: true })}</span>
                        {item.balance_after != null && (
                          <span className="text-muted-foreground/70">
                            {t('萤火余额')}:{' '}
                            <span className="tabular-nums font-extrabold">
                              {item.balance_after}
                            </span>
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-3 shrink-0">
                    <div className="flex flex-col items-end gap-1">
                      {isAdminAdjust && isZero ? (
                        <span className="text-xs font-black text-orange-600 dark:text-orange-400 bg-orange-500/10 px-2 py-0.5 rounded-full border border-orange-500/20">
                          {t('档位/权益变更')}
                        </span>
                      ) : isUpgrade && isZero ? (
                        <div className="flex flex-col items-end">
                          <span className="text-xs font-black text-amber-600 dark:text-amber-400 bg-amber-500/10 px-2 py-0.5 rounded-full border border-amber-500/20">
                            {t('会员权益生效')}
                          </span>
                          <span className="text-[11px] font-medium text-muted-foreground/60 mt-0.5">
                            0 {t('萤火')}
                          </span>
                        </div>
                      ) : (
                        <span
                          className={`text-sm font-black tabular-nums ${
                            isRefund
                              ? 'text-rose-600 dark:text-rose-400'
                              : isIncome
                                ? 'text-green-600 dark:text-green-500'
                                : isZero
                                  ? 'text-muted-foreground'
                                  : 'text-red-500'
                          }`}
                        >
                          {isIncome ? '+' : ''}
                          {item.firecores} {t('萤火')}
                        </span>
                      )}

                      {item.status !== 'completed' && (
                        <Badge
                          variant="outline"
                          className={`text-[10px] font-black px-2 py-0 h-5 rounded-full border-none ${getStatusColor(
                            item.status
                          )}`}
                        >
                          {getStatusLabel(item.status)}
                        </Badge>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
        </div>
      ) : (
        <div className="flex-1 flex items-center justify-center py-12">
          <EmptyState
            title={t('暂无收支记录')}
            description={t('您还没有萤火相关的收入或支出记录')}
          />
        </div>
      )}
    </div>
  )
}
