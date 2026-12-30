import React from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { t } from '@app/languages'
import { Label } from '../ui/label'
import { getEditionPolicy } from '../../../shared/edition/index'

const wechatQrImageUrl = new URL('../../../../assets/wechat-qr.jpg', import.meta.url).href

interface WechatQRDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export const WechatQRDialog: React.FC<WechatQRDialogProps> = ({ open, onOpenChange }) => {
  const isSearchFree = getEditionPolicy().isSearchFree
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm p-6">
        <DialogHeader>
          <DialogTitle className="text-center">{t('扫码加微信群')}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col items-center gap-10 mt-5">
          <img
            src={wechatQrImageUrl}
            alt={t('微信二维码')}
            className="w-64 h-64 object-contain rounded-lg"
          />
          <DialogDescription asChild className="text-center text-sm text-muted-foreground">
            <div>
              <Label className="bg-primary text-primary-foreground font-bold p-2 pl-4 pr-4 rounded-full">
                {isSearchFree
                  ? t('加微信并留言：萤核千寻，拉你进微信群交流')
                  : t('加微信并留言：萤核，拉你进微信群交流')}
              </Label>
              <p className="text-xs mt-5">{t('严禁广告或发邀请码')}</p>
            </div>
          </DialogDescription>
        </div>
      </DialogContent>
    </Dialog>
  )
}
