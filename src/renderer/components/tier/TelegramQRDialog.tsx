import React from 'react'
import { ExternalLink } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '../ui/dialog'
import { Button } from '../ui/button'
import { openExternalLink } from '../../lib/external-link'
import { t } from '@app/languages'

const TELEGRAM_CHANNEL_URL = 'https://t.me/firefly_ai_folder'
const TELEGRAM_HANDLE = '@firefly_ai_folder'
const telegramQrImageUrl = new URL('../../../../assets/telegram-qr.webp', import.meta.url).href

interface TelegramQRDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export const TelegramQRDialog: React.FC<TelegramQRDialogProps> = ({ open, onOpenChange }) => {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm p-6">
        <DialogHeader>
          <DialogTitle className="text-center">Telegram: {TELEGRAM_HANDLE}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col items-center gap-5 mt-3">
          <img
            src={telegramQrImageUrl}
            alt={`Telegram ${TELEGRAM_HANDLE}`}
            className="w-64 h-72 object-contain rounded-xl shadow-sm"
          />
          <DialogDescription
            asChild
            className="text-center text-xs text-muted-foreground space-y-3"
          >
            <div>
              <Button
                type="button"
                size="sm"
                className="rounded-full px-5 gap-1.5 font-semibold cursor-pointer"
                onClick={() => openExternalLink(TELEGRAM_CHANNEL_URL)}
              >
                <span>{TELEGRAM_HANDLE}</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </Button>
              <p className="text-xs text-muted-foreground/80">{t('严禁广告或发邀请码')}</p>
            </div>
          </DialogDescription>
        </div>
      </DialogContent>
    </Dialog>
  )
}
