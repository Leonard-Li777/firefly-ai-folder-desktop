import { ipcMain } from 'electron'
import { DeviceBindService } from '../../runtime-services/system/device-bind-service'
import {
  IntlOAuthService,
  type IntlOAuthProvider
} from '../../runtime-services/system/intl-oauth-service'
import { API_ERROR_CODES, logger, LogCategory } from '@firefly/shared'

export function registerDeviceBindIPCHandlers(): void {
  ipcMain.handle('deviceBind/getStatus', async () => {
    try {
      return await DeviceBindService.getInstance().getDeviceBindStatus()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/getStatus failed:', err)
      return { success: false, bound: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/createCode', async (_event, payload?: { forceRefresh?: boolean }) => {
    try {
      return await DeviceBindService.getInstance().createDeviceBindCode(!!payload?.forceRefresh)
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/createCode failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/pollResult', async (_event, { code, pollSecret }) => {
    try {
      return await DeviceBindService.getInstance().pollBindResult(code, pollSecret)
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/pollResult failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/sendEmailOtp', async (_event, { email }) => {
    try {
      return await DeviceBindService.getInstance().sendEmailOtp(email)
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/sendEmailOtp failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle(
    'deviceBind/completeEmailBinding',
    async (_event, { email, code, invitationCode }) => {
      try {
        return await DeviceBindService.getInstance().completeEmailBinding(
          email,
          code,
          invitationCode
        )
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/completeEmailBinding failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle(
    'deviceBind/completeOaContactBinding',
    async (_event, payload?: { invitationCode?: string }) => {
      try {
        return await DeviceBindService.getInstance().completeOaContactBinding(
          payload?.invitationCode
        )
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/completeOaContactBinding failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle('deviceBind/hasActiveBindSession', async () => {
    try {
      return DeviceBindService.getInstance().hasActiveBindSession()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/hasActiveBindSession failed:', err)
      return false
    }
  })

  ipcMain.handle('deviceBind/resetToQr', async () => {
    try {
      await DeviceBindService.getInstance().resetToQr()
      return { success: true }
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/resetToQr failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/getUnseatedSession', async () => {
    try {
      return await DeviceBindService.getInstance().getUnseatedSession()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/getUnseatedSession failed:', err)
      return { unseated: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle(
    'deviceBind/seatDevice',
    async (
      _event,
      payload?: {
        sessionToken?: string
        evictDeviceId?: string | null
        idempotencyKey?: string | null
      }
    ) => {
      try {
        return await DeviceBindService.getInstance().seatThisDevice(
          payload?.sessionToken,
          payload?.evictDeviceId,
          payload?.idempotencyKey
        )
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/seatDevice failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle(
    'deviceBind/buySlotAddon',
    async (
      _event,
      payload: {
        sessionToken?: string
        clientOpId?: string
        mode: 'buy_only' | 'buy_and_seat'
      }
    ) => {
      try {
        return await DeviceBindService.getInstance().buyDeviceSlotAddon(payload)
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/buySlotAddon failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle(
    'deviceBind/listSeatedDevices',
    async (_event, payload?: { sessionToken?: string }) => {
      try {
        return await DeviceBindService.getInstance().listSeatedDevices(payload?.sessionToken)
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/listSeatedDevices failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle(
    'deviceBind/unbindDevice',
    async (
      _event,
      payload?: { deviceId?: string; machineId?: string; idempotencyKey?: string }
    ) => {
      try {
        return await DeviceBindService.getInstance().unbindDevice(payload)
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/unbindDevice failed:', err)
        return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle('deviceBind/logout', async () => {
    try {
      return await DeviceBindService.getInstance().logout()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/logout failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  // --- 国际版零成本 OAuth + Resend Email OTP 认证通道 ---

  ipcMain.handle(
    'deviceBind/startIntlOAuth',
    async (_event, payload: { provider: IntlOAuthProvider; forceAccountPicker?: boolean }) => {
      try {
        return await IntlOAuthService.getInstance().startIntlOAuth(payload)
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/startIntlOAuth failed:', err)
        return { success: false, status: 'error', error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle('deviceBind/reopenIntlOAuthBrowser', async () => {
    try {
      return await IntlOAuthService.getInstance().reopenIntlOAuthBrowser()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/reopenIntlOAuthBrowser failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/cancelIntlOAuth', async () => {
    try {
      return await IntlOAuthService.getInstance().cancelIntlOAuth()
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/cancelIntlOAuth failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle('deviceBind/sendIntlEmailOtp', async (_event, payload: { email: string }) => {
    try {
      return await IntlOAuthService.getInstance().sendIntlEmailOtp(payload)
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/sendIntlEmailOtp failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })

  ipcMain.handle(
    'deviceBind/verifyIntlEmailOtp',
    async (_event, payload: { email: string; code: string }) => {
      try {
        return await IntlOAuthService.getInstance().verifyIntlEmailOtp(payload)
      } catch (err: any) {
        logger.error(LogCategory.IPC, '[IPC] deviceBind/verifyIntlEmailOtp failed:', err)
        return { success: false, status: 'error', error_code: API_ERROR_CODES.INTERNAL_ERROR }
      }
    }
  )

  ipcMain.handle('deviceBind/clearDeviceToken', async () => {
    try {
      await DeviceBindService.getInstance().clearDeviceToken()
      return { success: true }
    } catch (err: any) {
      logger.error(LogCategory.IPC, '[IPC] deviceBind/clearDeviceToken failed:', err)
      return { success: false, error_code: API_ERROR_CODES.INTERNAL_ERROR }
    }
  })
}
