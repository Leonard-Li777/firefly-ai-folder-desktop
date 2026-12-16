export interface CampaignBenefitPayload {
  status?: string
  fan_pro_days?: number
  fan_bonus_firecores?: number
}

export interface PromoRedeemSuccessPayload {
  reward_type?: 'firecores' | 'pro_days' | 'pro_lifetime' | string
  reward_value?: number
}

type TranslateFn = (msg: string, params?: Record<string, any>) => string

/**
 * 将云端返回的 campaign_benefit 转为面向用户的大白话提示。
 * 返回 null 表示非活动路径，调用方可展示常规邀请成功文案。
 */
export function formatCampaignBenefitMessage(
  benefit: CampaignBenefitPayload | null | undefined,
  t: TranslateFn
): string | null {
  if (!benefit || !benefit.status) return null

  if (benefit.status === 'granted') {
    const proDays = Number(benefit.fan_pro_days || 0)
    const firecores = Number(benefit.fan_bonus_firecores || 0)
    if (proDays > 0 && firecores > 0) {
      return t('联名福利已到账！已获得 {days} 天 Pro 会员与 {firecores} 萤火奖励', {
        days: proDays,
        firecores
      })
    }
    if (proDays > 0) {
      return t('联名福利已到账！已获得 {days} 天 Pro 会员', { days: proDays })
    }
    if (firecores > 0) {
      return t('联名福利已到账！已获得 {firecores} 萤火奖励', { firecores })
    }
    return t('联名福利已到账！')
  }

  if (benefit.status === 'quota_exhausted') {
    return t('本次联名活动加赠名额已领完，已为您发放常规邀请奖励')
  }

  if (benefit.status === 'not_in_window' || benefit.status === 'campaign_inactive') {
    return t('联名活动暂未生效，已为您发放常规邀请奖励')
  }

  return null
}

/**
 * 将一次性福利码核销成功结果转为大白话提示。
 */
export function formatPromoRedeemSuccessMessage(
  result: PromoRedeemSuccessPayload | null | undefined,
  t: TranslateFn
): string {
  if (!result) return t('福利码兑换成功！')
  if (result.reward_type === 'pro_lifetime') {
    return t('福利码兑换成功！已为您开通终身 Pro 会员')
  }
  if (result.reward_type === 'pro_days') {
    return t('福利码兑换成功！已到账 {days} 天 Pro 会员', { days: Number(result.reward_value || 0) })
  }
  if (result.reward_type === 'firecores') {
    return t('福利码兑换成功！已到账 {amount} 萤火', { amount: Number(result.reward_value || 0) })
  }
  return t('福利码兑换成功！')
}
