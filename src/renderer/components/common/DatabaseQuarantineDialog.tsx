import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../ui/alert-dialog'
import { Button } from '../ui/button'
import { t } from '@app/languages'

/**
 * 全局本地资料库异常隔离修复引导弹窗（Spec §2.3 / Ticket 06）。
 *
 * 订阅主进程广播的 `database:quarantined` 事件，以面向普通用户的白话文案说明：
 * 原始文件不受影响、当前已暂停写入，并引导用户一键触发隔离重启修复（防重入连点）。
 */
export const DatabaseQuarantineDialog: React.FC = () => {
  const [open, setOpen] = useState(false)
  const [isRepairing, setIsRepairing] = useState(false)
  const [relaunchCapped, setRelaunchCapped] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const repairingRef = useRef(false)
  const relaunchCappedRef = useRef(false)

  useEffect(() => {
    const subscribe = window.electronAPI?.database?.onDatabaseQuarantined
    if (typeof subscribe !== 'function') return

    const unsubscribe = subscribe(payload => {
      if (payload?.code !== 'DB_QUARANTINED') return
      // 修复执行中忽略重复广播，避免冲刷加载态
      if (repairingRef.current) return
      // 已达自动重启上限时保留上限提示，不被后续广播重置回可点击状态
      if (relaunchCappedRef.current) {
        setOpen(true)
        return
      }
      setErrorMessage(null)
      setOpen(true)
    })

    return () => {
      if (typeof unsubscribe === 'function') {
        unsubscribe()
      }
    }
  }, [])

  const handleConfirmRelaunch = async () => {
    if (repairingRef.current) return
    const confirmApi = window.electronAPI?.database?.confirmQuarantineRelaunch
    if (typeof confirmApi !== 'function') {
      setErrorMessage(t('重启修复未能自动完成，请手动关闭并重新打开应用。'))
      return
    }

    repairingRef.current = true
    setIsRepairing(true)
    setErrorMessage(null)

    try {
      const result = await confirmApi()
      if (result && 'ok' in result && result.ok === false) {
        setErrorMessage(t('重启修复未能自动完成，请手动关闭并重新打开应用。'))
        setIsRepairing(false)
        repairingRef.current = false
        return
      }

      if (result && 'relaunchCapped' in result && result.relaunchCapped) {
        relaunchCappedRef.current = true
        setRelaunchCapped(true)
        setIsRepairing(false)
        repairingRef.current = false
        return
      }

      if (!result) {
        setErrorMessage(t('重启修复未能自动完成，请手动关闭并重新打开应用。'))
        setIsRepairing(false)
        repairingRef.current = false
        return
      }

      if ('relaunched' in result && !result.relaunched) {
        setErrorMessage(t('隔离已完成，但未能自动重启，请手动关闭并重新打开应用。'))
        setIsRepairing(false)
        repairingRef.current = false
      }
    } catch {
      setErrorMessage(t('重启修复未能自动完成，请手动关闭并重新打开应用。'))
      setIsRepairing(false)
      repairingRef.current = false
    }
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={nextOpen => {
        // 仅允许在达到自动重启上限且未处于执行中时关闭弹窗，防止误点遮罩跳过修复引导
        if (!nextOpen && relaunchCapped && !isRepairing) {
          setOpen(false)
        }
      }}
    >
      <AlertDialogContent
        className="border-2 border-destructive/40"
        data-testid="database-quarantine-dialog"
        onEscapeKeyDown={e => {
          if (!relaunchCapped || isRepairing) {
            e.preventDefault()
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2 text-lg text-destructive">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            {t('本地资料库异常，需要重启修复')}
          </AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="space-y-3 text-sm text-foreground pt-1">
              <p>
                {t(
                  '检测到本地资料库数据异常。为保护您的数据安全，当前已暂停写入操作；您的本地原始文件不会受到任何删除或修改。'
                )}
              </p>
              <p className="text-muted-foreground">
                {t('点击下方按钮将安全隔离异常记录并重启应用，重启后会自动重新建立文件索引。')}
              </p>
              {relaunchCapped && (
                <div
                  className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs"
                  role="alert"
                >
                  {t(
                    '自动重启次数已达上限，请手动关闭并重新打开应用，或联系支持人员协助恢复。'
                  )}
                </div>
              )}
              {errorMessage && (
                <div
                  className="p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-destructive text-xs"
                  role="alert"
                >
                  {errorMessage}
                </div>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          {relaunchCapped ? (
            <Button variant="outline" onClick={() => setOpen(false)}>
              {t('我知道了')}
            </Button>
          ) : (
            <Button
              variant="destructive"
              onClick={handleConfirmRelaunch}
              disabled={isRepairing}
              className="gap-2"
              data-testid="database-quarantine-confirm-btn"
            >
              {isRepairing ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  {t('正在隔离并重启...')}
                </>
              ) : (
                <>
                  <RefreshCw className="w-4 h-4" />
                  {t('立即隔离并重启修复')}
                </>
              )}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
