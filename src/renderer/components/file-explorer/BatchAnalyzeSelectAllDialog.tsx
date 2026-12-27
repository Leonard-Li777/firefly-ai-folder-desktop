import React, { useRef } from 'react'
import i18nScope, { t } from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import { MaterialIcon } from '../../lib/utils'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../ui/alert-dialog'

export interface BatchAnalyzeSelectAllDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  itemCount: number
  onConfirm: () => void
}

/**
 * 真实目录页未勾选任何文件时点击「批量分析」的确认弹窗。
 * 询问用户是否全选当前列表并立即开始批量分析，默认聚焦「确认」按钮以支持回车直接执行。
 */
export const BatchAnalyzeSelectAllDialog: React.FC<BatchAnalyzeSelectAllDialogProps> = ({
  open,
  onOpenChange,
  itemCount,
  onConfirm
}) => {
  useVoerkaI18n(i18nScope)
  const confirmButtonRef = useRef<HTMLButtonElement>(null)

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        className="max-w-md"
        data-testid="batch-analyze-select-all-dialog"
        onOpenAutoFocus={e => {
          // Radix AlertDialog 默认将焦点落在取消按钮上；按需求显式改为默认聚焦「确认」按钮
          e.preventDefault()
          confirmButtonRef.current?.focus()
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-base">
            <MaterialIcon icon="auto_awesome" className="text-lg text-primary" />
            <span>{t('全选并开始批量分析')}</span>
          </AlertDialogTitle>
          <AlertDialogDescription className="pt-1 text-sm text-muted-foreground">
            {t('当前未勾选任何文件，是否全选当前列表中的 {count} 项并开始批量分析？', {
              count: itemCount
            })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="mt-2">
          <AlertDialogCancel
            className="cursor-pointer"
            data-testid="batch-analyze-select-all-cancel"
          >
            {t('取消')}
          </AlertDialogCancel>
          <AlertDialogAction
            ref={confirmButtonRef}
            onClick={onConfirm}
            className="cursor-pointer"
            data-testid="batch-analyze-select-all-confirm"
          >
            {t('确认')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
