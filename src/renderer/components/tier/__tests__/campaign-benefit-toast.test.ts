import { describe, it, expect } from 'vitest'
import { API_ERROR_CODES } from '@firefly/shared'
import { translateApiError } from '../../../constants/api-error-i18n'
import {
  formatCampaignBenefitMessage,
  formatPromoRedeemSuccessMessage
} from '../campaign-benefit-toast'

const mockT = (msg: string, params?: Record<string, any>) => {
  if (!params) return msg
  return Object.entries(params).reduce(
    (acc, [k, v]) => acc.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v)),
    msg
  )
}

describe('campaign-benefit-toast & promo error code i18n', () => {
  it('formats granted, quota_exhausted, and inactive campaign benefits', () => {
    expect(
      formatCampaignBenefitMessage(
        { status: 'granted', fan_pro_days: 14, fan_bonus_firecores: 300 },
        mockT
      )
    ).toContain('14 天 Pro 会员与 300 萤火')

    expect(formatCampaignBenefitMessage({ status: 'quota_exhausted' }, mockT)).toContain(
      '常规邀请奖励'
    )
    expect(formatCampaignBenefitMessage({ status: 'not_in_window' }, mockT)).toContain(
      '常规邀请奖励'
    )
    expect(formatCampaignBenefitMessage(null, mockT)).toBeNull()
  })

  it('formats promo redeem success messages', () => {
    expect(formatPromoRedeemSuccessMessage({ reward_type: 'pro_lifetime' }, mockT)).toContain(
      '终身 Pro'
    )
    expect(
      formatPromoRedeemSuccessMessage({ reward_type: 'pro_days', reward_value: 30 }, mockT)
    ).toContain('30 天 Pro')
    expect(
      formatPromoRedeemSuccessMessage({ reward_type: 'firecores', reward_value: 500 }, mockT)
    ).toContain('500 萤火')
  })

  it('translates all newly added promo/KOL error codes via api-error-i18n', () => {
    const codes = [
      API_ERROR_CODES.PROMO_CODE_NOT_FOUND,
      API_ERROR_CODES.PROMO_CODE_ALREADY_USED,
      API_ERROR_CODES.PROMO_CODE_EXPIRED,
      API_ERROR_CODES.PROMO_CODE_NOT_APPLICABLE,
      API_ERROR_CODES.PROMO_CODE_CAMPAIGN_LIMIT_REACHED
    ]
    for (const code of codes) {
      const msg = translateApiError(code, undefined, mockT)
      expect(typeof msg).toBe('string')
      expect(msg.length).toBeGreaterThan(2)
      expect(msg).not.toBe(code)
    }
  })
})
