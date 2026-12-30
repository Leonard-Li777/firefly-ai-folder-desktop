// @oss-thin-shell: 完整版与 Alight 共用的公众号二维码与口令输入纯 UI 面板，无核心算法或云端策略
import React, { useState } from 'react'
import { Input } from '../ui/input'
import { useVoerkaI18n } from '@voerkai18n/react'
import { i18nScope } from '@app/languages'

export const oaQrImageUrl = new URL('../../assets/official-account-qr.jpg', import.meta.url).href
export const OA_ACCOUNT_NAME = '萤核智能文件夹'
export const OA_FOLLOW_PASSCODE = '7394'

/**
 * 校验 4 位公众号口令（忽略空白字符）
 */
export function isValidOaPasscode(rawPasscode: string): boolean {
  return rawPasscode.replace(/\s+/g, '') === OA_FOLLOW_PASSCODE
}

export interface WechatOaPasscodePanelProps {
  passcode: string
  onPasscodeChange: (nextValue: string) => void
  onSubmit?: () => void
  disabled?: boolean
  submitDisabled?: boolean
}

/**
 * 微信公众号二维码 + 4 位数字口令输入面板（完整版 Stage 2 与 Alight 欢迎向导共用）
 */
export const WechatOaPasscodePanel: React.FC<WechatOaPasscodePanelProps> = ({
  passcode,
  onPasscodeChange,
  onSubmit,
  disabled = false,
  submitDisabled = false
}) => {
  const { t } = useVoerkaI18n(i18nScope)
  const [oaQrLoadFailed, setOaQrLoadFailed] = useState(false)

  return (
    <div className="space-y-3.5" data-testid="panel-wechat-oa">
      {/* 居中大号公众号二维码 */}
      <div className="flex flex-col items-center p-4 rounded-2xl bg-muted/40 border border-border/60 space-y-3">
        <div className="w-48 h-48 rounded-2xl bg-white p-2 border border-border/60 shadow-inner flex items-center justify-center overflow-hidden">
          {oaQrLoadFailed ? (
            <div className="text-xs text-center text-muted-foreground leading-relaxed px-2">
              {t('二维码加载失败，请在微信搜索关注“{name}”', { name: OA_ACCOUNT_NAME })}
            </div>
          ) : (
            <img
              data-testid="oa-qr-image"
              src={oaQrImageUrl}
              alt={t('{name}公众号二维码', { name: OA_ACCOUNT_NAME })}
              className="w-full h-full object-contain"
              onError={() => {
                setOaQrLoadFailed(true)
              }}
            />
          )}
        </div>
        <div className="text-center space-y-1">
          <div className="text-xs font-semibold text-foreground">
            {t('微信扫一扫关注「{name}」', { name: OA_ACCOUNT_NAME })}
          </div>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {t('关注后点「私信」查看欢迎语中的 4 位数字口令（也可回复“口令”获取）')}
          </p>
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="text-xs font-semibold text-foreground">{t('输入 4 位数字口令')}</label>
        <Input
          data-testid="oa-passcode-input"
          type="text"
          inputMode="numeric"
          maxLength={4}
          placeholder={t('输入公众号回复的 4 位数字口令')}
          value={passcode}
          onChange={e => {
            onPasscodeChange(e.target.value.replace(/\D/g, '').slice(0, 4))
          }}
          onKeyDown={e => {
            if (
              e.key === 'Enter' &&
              !e.nativeEvent.isComposing &&
              passcode.trim() &&
              !disabled &&
              !submitDisabled
            ) {
              onSubmit?.()
            }
          }}
          disabled={disabled}
          className="text-center text-base h-10 font-mono tracking-[0.35em]"
        />
      </div>
    </div>
  )
}
