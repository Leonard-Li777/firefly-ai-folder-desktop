/**
 * This file will automatically be loaded by vite and run in the "renderer" context.
 * To learn more about the differences between the "main" and the "renderer" context in
 * Electron, visit:
 *
 * https://electronjs.org/docs/tutorial/process-model
 *
 * By default, Node.js integration in this file is disabled. When enabling Node.js integration
 * in a renderer process, please be aware of potential security implications. You can read
 * more about security risks here:
 *
 * https://electronjs.org/docs/tutorial/security
 *
 * To enable Node.js integration in this file, open up `main.ts` and enable the `nodeIntegration`
 * flag:
 *
 * ```
 *  // Create the browser window.
 *  mainWindow = new BrowserWindow({
 *    width: 800,
 *    height: 600,
 *    webPreferences: {
 *      nodeIntegration: true
 *    }
 *  });
 * ```
 */

import { registerEditionPolicyProvider } from '@firefly/shared'
import { getEditionPolicy } from '../shared/edition'

registerEditionPolicyProvider(() => getEditionPolicy())

import './index.css'
import './i18n-layout.css'
// import './i18n' // 导入i18n配置
import './stores/config-sync'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter as Router } from 'react-router-dom'
import App from './App'

import { ThemeProvider } from './components/ui/theme-provider'
import { LogCategory, logger } from '@firefly/shared'

import { VoerkaI18nProvider } from '@voerkai18n/react'

import { PostHogProvider } from '@posthog/react'
import posthog, { initPostHog } from './lib/posthog'
import {
  BoundedLogQueue,
  DailyErrorQuotaTracker,
  dispatchForwardedLogItem
} from './lib/renderer-log-queue'

// 初始化 PostHog
initPostHog()

// 渲染React应用
const container = document.getElementById('root')
if (container) {
  const root = createRoot(container)
  root.render(
    <PostHogProvider client={posthog as any}>
      <Router>
        <VoerkaI18nProvider>
          <ThemeProvider defaultTheme="auto" defaultColorScheme="blue" storageKey="vite-ui-theme">
            <App />
          </ThemeProvider>
        </VoerkaI18nProvider>
      </Router>
    </PostHogProvider>
  )
}

window.addEventListener('error', event => {
  const { message, filename, lineno, colno, error } = event
  const errorInfo = {
    message,
    filename,
    lineno,
    colno,
    stack: error ? error.stack : 'N/A'
  }
  ;(window as any).ipcRenderer?.send('renderer-error', errorInfo)

  // 捕获到 PostHog
  if (error) {
    posthog.captureException(error, {
      source: 'window-error-listener',
      ...errorInfo
    })
  }
})

window.addEventListener('unhandledrejection', event => {
  const errorInfo = {
    message: event.reason.message || 'Unhandled rejection',
    stack: event.reason.stack || 'N/A'
  }
  ;(window as any).ipcRenderer?.send('renderer-error', errorInfo)

  // 捕获到 PostHog
  posthog.captureException(event.reason, {
    source: 'window-unhandledrejection-listener',
    ...errorInfo
  })
})

// PostHog 结构化日志直采与每日配额熔断管理 (≤50条/天 + 60s 错误指纹去重，内存缓存 + 异步落盘)
const dailyErrorQuota = new DailyErrorQuotaTracker()

// 调度队列：分帧摊平处理，硬上限 1,000 条防后台最小化或日志风暴下内存无界增长
const logQueue = new BoundedLogQueue(1000)
let isProcessingQueue = false

const processLogItem = (payload: any) => {
  dispatchForwardedLogItem(payload, {
    consoleObj: window.console,
    quotaTracker: dailyErrorQuota,
    onCaptureError: eventPayload => {
      import('./lib/posthog')
        .then(({ captureEvent }) => {
          captureEvent('app_log', eventPayload)
        })
        .catch(() => {})
    }
  })
}

const scheduleProcessQueue = () => {
  if (isProcessingQueue || logQueue.length === 0) return
  isProcessingQueue = true

  // 每次处理最多 15 条，避免长任务阻塞 UI
  const chunk = logQueue.drain(15)
  for (const item of chunk) {
    processLogItem(item)
  }

  isProcessingQueue = false
  if (logQueue.length > 0) {
    // 使用 setTimeout(..., 16) 保证在后台/失焦时仍能持续排空，不依赖 rAF
    setTimeout(scheduleProcessQueue, 16)
  }
}

// 监听后端转发的日志并显示在控制台
if (window.electronAPI?.onLogForwarded) {
  window.electronAPI.onLogForwarded(payload => {
    logQueue.enqueue(payload)
    scheduleProcessQueue()
  })
}

if (window.electronAPI?.onLogBatchForwarded) {
  window.electronAPI.onLogBatchForwarded(payloads => {
    logQueue.enqueueBatch(payloads)
    scheduleProcessQueue()
  })
}

logger.info(LogCategory.RENDERER, '🚀 React 19应用已启动，日志转发系统已就绪')
