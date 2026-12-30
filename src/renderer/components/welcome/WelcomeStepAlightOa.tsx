// @oss-thin-shell: Alight 欢迎向导公众号口令验证纯 UI 步骤，复用 WechatOaPasscodePanel，无核心算法
import React, { useState } from 'react'
import { Button } from '../ui/button'
import { Card, CardContent } from '../ui/card'
import { WelcomeStepLayout } from './WelcomeStepLayout'
import { WechatOaPasscodePanel, isValidOaPasscode } from '../tier/WechatOaPasscodePanel'
import { toast } from '../common/Toast'
import { useVoerkaI18n } from '@voerkai18n/react'
import { i18nScope } from '@app/languages'

interface WelcomeStepAlightOaProps {
  onBack: () => void
  onVerified: () => void | Promise<void>
}

/**
 * 萤核千寻（Alight / search_free）中国大陆中文用户专属 Step 2：
 * 跳过小程序登录与邀请码，仅要求关注公众号并输入 4 位数字口令。
 */
export function WelcomeStepAlightOa({ onBack, onVerified }: WelcomeStepAlightOaProps) {
  const { t } = useVoerkaI18n(i18nScope)
  const [passcode, setPasscode] = useState('')
  const [passcodeError, setPasscodeError] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const handleSubmit = async () => {
    if (submitting) return
    if (!isValidOaPasscode(passcode)) {
      setPasscodeError(true)
      toast.error(t('口令不正确，请核对公众号自动回复'))
      return
    }

    setPasscodeError(false)
    setSubmitting(true)
    try {
      await onVerified()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <WelcomeStepLayout
      testId="welcome-step-alight-oa-container"
      maxWidthClass="max-w-md"
      title={t('关注公众号填口令')}
      subtitle={t('关注后点「私信」查看欢迎语中的 4 位数字口令（也可回复“口令”获取）')}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            data-testid="welcome-alight-oa-back-btn"
            disabled={submitting}
            onClick={onBack}
            className="h-10 rounded-lg px-5 text-sm font-medium"
          >
            {t('上一步')}
          </Button>
          <Button
            type="button"
            data-testid="welcome-alight-oa-submit-btn"
            disabled={submitting || passcode.trim().length < 4}
            onClick={() => void handleSubmit()}
            className="h-10 rounded-lg bg-primary px-6 text-sm font-semibold text-primary-foreground hover:bg-primary/90"
          >
            {t('继续')}
          </Button>
        </>
      }
    >
      <Card className="rounded-xl bg-card shadow-sm ring-1 ring-border p-4">
        <CardContent className="p-0 space-y-2">
          <WechatOaPasscodePanel
            passcode={passcode}
            onPasscodeChange={nextValue => {
              setPasscode(nextValue)
              if (passcodeError) setPasscodeError(false)
            }}
            onSubmit={() => void handleSubmit()}
            disabled={submitting}
            submitDisabled={passcode.trim().length < 4}
          />
          {passcodeError && (
            <p
              data-testid="welcome-alight-oa-error"
              className="text-xs text-destructive text-center"
            >
              {t('口令不正确，请核对公众号自动回复')}
            </p>
          )}
        </CardContent>
      </Card>
    </WelcomeStepLayout>
  )
}
