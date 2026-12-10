/**
 * 萤火点数收支流水明细 Tab
 * 大文件模块化拆分：从 FirecoresRulesDialog.tsx 原样迁出
 */

import React, { useEffect } from 'react'
import { t } from '@app/languages'
import { Loader2, Copy, Crown, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { formatPrice } from '../../../lib/utils'
import { Badge } from '../../ui/badge'
import { formatDateTime, parseAdminAdjustAxes } from '@firefly/shared'
import { toast } from '../../common/Toast'
import { useTierStore } from '../../../stores/tier-store'
import { EmptyState } from '../../common/EmptyState'

/**
 * 收支流水 Tab 内容
 * 展示用户的萤火收入与支出记录，切到该 Tab 时自动拉取最新数据
 */
export const ConsumptionDetailTab: React.FC = () => {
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
      case 'spend_device_unbind':
        return t('解绑设备')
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
