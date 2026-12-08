import * as crypto from 'crypto'
import * as path from 'path'
import * as fs from 'fs'
import { platformAdapter } from '@firefly/electron-llamaIndex-service'
import { LogLevel, LogEntry, AppError, ErrorType } from '@firefly/types'
import {
  LogCategory,
  LogCategoryColors,
  maskSensitiveInfo,
  isE2ETestEnvironment
} from '@firefly/shared'

/**
 * 日志服务类
 */
export class LoggingService {
  private static instance: LoggingService
  private static readonly BATCH_SIZE = 256
  private static readonly FLUSH_INTERVAL_MS = 100
  private static readonly MAX_BUFFER_SIZE = 10000

  private logEntries: LogEntry[] = []
  private runId: string = crypto.randomUUID()
  private currentSessionId: string | null = null
  private logSequence: number = 0

  private writeBuffer: string[] = []
  private inFlightLines: string[] = []
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private writeQueuePromise: Promise<void> = Promise.resolve()
  private batchSequence = 0
  private droppedBufferCount = 0

  public getRunId(): string {
    return this.runId
  }

  public bindSessionId(sessionId: string): void {
    if (this.currentSessionId !== sessionId) {
      this.currentSessionId = sessionId
      this.info(LogCategory.SYSTEM, `[PostHog Session Bind] run=${this.runId} session=${sessionId}`)
    }
  }

  public getLogSequence(): number {
    return ++this.logSequence
  }

  public getCurrentSessionId(): string | null {
    return this.currentSessionId
  }
  private customFilePath: string | null = null
  private ensuredLogDir: string | null = null
  private config: {
    level: LogLevel
    maxFileSize: number
    maxFiles: number
    enableConsole: boolean
    enableFile: boolean
    filePath: string
    enableStructuredLogging: boolean
    enableErrorTracking: boolean
  }

  /** 动态解析默认日志文件路径 */
  private resolveDefaultLogFilePath(): string {
    return path.join(platformAdapter.getAppDataPath(), 'logs', 'app.log')
  }

  /** 动态解析当前日志文件路径（显式配置优先，否则随当前 userData 实时解析） */
  private resolveLogFilePath(): string {
    return this.customFilePath ?? this.resolveDefaultLogFilePath()
  }

  private normalizeCustomFilePath(value: unknown): string | null {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    if (!trimmed) return null
    // 回传当前动态默认路径（如 updateConfig({ ...getConfig(), level })）时保持惰性求值，不固化为静态路径
    if (path.resolve(trimmed) === path.resolve(this.resolveDefaultLogFilePath())) {
      return null
    }
    return trimmed
  }

  private attachDynamicFilePath(target: typeof this.config): typeof this.config {
    Object.defineProperty(target, 'filePath', {
      enumerable: true,
      configurable: true,
      get: () => this.resolveLogFilePath(),
      set: (value: string) => {
        this.customFilePath = this.normalizeCustomFilePath(value)
      }
    })
    return target
  }

  private constructor() {
    let initialLevel = LogLevel.INFO
    const envLogLevel = process.env.LOG_LEVEL?.toLowerCase()
    const isE2E = isE2ETestEnvironment() || process.env.IS_E2E_TEST === 'true'
    const isDebugMode =
      isE2E || !!(envLogLevel && (envLogLevel.includes('debug') || envLogLevel.includes('all')))

    if (isDebugMode) {
      initialLevel = LogLevel.DEBUG
    } else if (envLogLevel && envLogLevel.includes('trace')) {
      initialLevel = LogLevel.TRACE
    } else if (envLogLevel && envLogLevel.includes('warn')) {
      initialLevel = LogLevel.WARN
    } else if (envLogLevel && envLogLevel.includes('error')) {
      initialLevel = LogLevel.ERROR
    }

    // 严禁在构造期固化 userData 或提前 mkdirSync，防止打包 chunk 早于
    // initWorktreeEnvironment() 求值时在未隔离目录下创建空 logs/ 目录（ADR-0083）
    this.config = this.attachDynamicFilePath({
      level: initialLevel,
      maxFileSize: 10 * 1024 * 1024, // 10MB
      maxFiles: 5,
      enableConsole: isDebugMode,
      enableFile: true,
      filePath: '',
      enableStructuredLogging: true,
      enableErrorTracking: false
    })

    // 设置全局错误处理
    this.setupGlobalErrorHandling()

    // IO-07: 进程退出兜底同步刷盘（具名方法供 sync-allowlist.ts 精确登记 INV-6）
    process.on('exit', () => {
      this.handleProcessExitFlush()
    })
  }

  /** process.on('exit') 专用同步尾刷钩子（INV-6 / IO-07） */
  private handleProcessExitFlush(): void {
    this.flushSync()
  }

  /**
   * 动态设置日志过滤级别
   */
  public setLevel(level: LogLevel): void {
    this.config.level = level
  }

  private suppressDuplicates = true
  private suppressWindowMs = 60 * 1000
  private suppressionMap: Map<string, { count: number; firstTs: number; lastTs: number }> =
    new Map()

  private stableSerialize(obj: any): string {
    if (obj === null || obj === undefined) return 'null'
    if (typeof obj !== 'object') return String(obj)
    if (Array.isArray(obj)) return `[${obj.map(v => this.stableSerialize(v)).join(',')}]`
    const keys = Object.keys(obj).sort()
    const entries = keys.map(k => `"${k}":${this.stableSerialize((obj as any)[k])}`)
    return `{${entries.join(',')}}`
  }

  private makeSuppressionKey(entry: LogEntry): string {
    const dataSig = this.stableSerialize(entry.data)
    return `${entry.level}|${entry.category}|${entry.message}|${dataSig}`
  }

  /**
   * 获取单例实例
   */
  public static getInstance(): LoggingService {
    if (!LoggingService.instance) {
      LoggingService.instance = new LoggingService()
    }
    return LoggingService.instance
  }

  /**
   * 设置全局错误处理
   */
  private setupGlobalErrorHandling(): void {
    if (this.config.enableErrorTracking) {
      process.on('uncaughtException', error => {
        this.error(LogCategory.ERROR, '未捕获的异常', {
          error: error.message,
          stack: error.stack,
          name: error.name
        })
      })

      process.on('unhandledRejection', (reason, promise) => {
        this.error(LogCategory.ERROR, '未处理的Promise拒绝', {
          reason: reason instanceof Error ? reason.message : String(reason),
          promise: promise.toString()
        })
      })
    }
  }

  /**
   * 记录错误级别日志
   */
  public error(category: LogCategory, message: string, data?: any, stack?: string): void {
    this.log(LogLevel.ERROR, category, message, data, stack)
  }

  /**
   * 记录警告级别日志
   */
  public warn(category: LogCategory, message: string, data?: any): void {
    this.log(LogLevel.WARN, category, message, data)
  }

  /**
   * 记录信息级别日志
   */
  public info(category: LogCategory, message: string, data?: any): void {
    this.log(LogLevel.INFO, category, message, data)
  }

  /**
   * 记录调试级别日志
   */
  public debug(category: LogCategory, message: string, data?: any): void {
    this.log(LogLevel.DEBUG, category, message, data)
  }

  /**
   * 记录跟踪级别日志
   */
  public trace(category: LogCategory, message: string, data?: any): void {
    this.log(LogLevel.TRACE, category, message, data)
  }

  /**
   * 记录应用错误
   */
  public logAppError(error: AppError): void {
    this.error(
      LogCategory.ERROR,
      error.code,
      {
        message: error.message,
        details: error.details,
        context: error.context,
        recoverable: error.recoverable,
        errorType: error.type
      },
      error.stack
    )
  }

  /**
   * 记录日志
   */
  public log(
    level: LogLevel,
    category: LogCategory,
    message: string,
    data?: any,
    stack?: string
  ): void {
    if (level > this.config.level) {
      return
    }

    // 对消息和数据中的文件名及 API Key 做脱敏处理（console 和文件输出均脱敏）
    const sanitizedMessage = maskSensitiveInfo(message)
    const sanitizedData = this.sanitizeData(data)

    const logEntry: LogEntry = {
      timestamp: new Date(),
      level,
      category: category as string,
      message: sanitizedMessage,
      data: sanitizedData,
      stack
    }

    // 添加到内存中的日志列表
    this.logEntries.push(logEntry)

    // 保持日志数量在合理范围内
    if (this.logEntries.length > 10000) {
      this.logEntries = this.logEntries.slice(-10000)
    }

    if (this.suppressDuplicates) {
      const key = this.makeSuppressionKey(logEntry)
      const now = Date.now()
      const record = this.suppressionMap.get(key)
      if (!record) {
        this.suppressionMap.set(key, { count: 1, firstTs: now, lastTs: now })
      } else {
        if (now - record.lastTs < this.suppressWindowMs) {
          record.count += 1
          record.lastTs = now
          return
        } else {
          if (record.count > 1) {
            const summary: LogEntry = {
              timestamp: new Date(),
              level: LogLevel.INFO,
              category: logEntry.category,
              message: `重复日志已抑制 ${record.count} 次: ${logEntry.message}`,
              data: undefined,
              stack: undefined
            }
            if (this.config.enableConsole) {
              this.logToConsole(summary)
            }
            if (this.config.enableFile) {
              this.logToFile(summary)
            }
          }
          this.suppressionMap.set(key, { count: 1, firstTs: now, lastTs: now })
        }
      }
    }

    // 控制台输出
    if (this.config.enableConsole) {
      this.logToConsole(logEntry)
    }

    // 文件输出
    if (this.config.enableFile) {
      this.logToFile(logEntry)
    }
  }

  /**
   * 递归对日志数据中的字符串值做脱敏处理（文件名 + API Key + 插件大白话）
   * 遵循规格：plugin-log-plain-language-sanitization-spec.md 全环境强制生效
   */
  private sanitizeData(data: any, depth = 0): any {
    if (data === null || data === undefined) return data
    if (depth > 15) return Array.isArray(data) ? '[Array...]' : '[Object...]'

    if (typeof data === 'string') {
      // 开发模式：不脱敏，原样输出完整字符串
      if (process.env.NODE_ENV === 'development') return data
      return maskSensitiveInfo(data)
    }
    if (typeof data === 'number' || typeof data === 'boolean') {
      return data
    }
    if (data instanceof Error || data instanceof Date || data instanceof RegExp) {
      return data
    }
    // 开发模式：不截断数组/对象，原样输出
    if (process.env.NODE_ENV === 'development') {
      if (Array.isArray(data)) return data.map(item => this.sanitizeData(item, depth + 1))
      const devOut: any = {}
      for (const key of Object.keys(data)) {
        devOut[key] = this.sanitizeData(data[key], depth + 1)
      }
      return devOut
    }
    if (Array.isArray(data)) {
      if (data.length > 100) {
        return [
          ...data.slice(0, 100).map(item => this.sanitizeData(item, depth + 1)),
          `... [数组其余 ${data.length - 100} 项已省略]`
        ]
      }
      return data.map(item => this.sanitizeData(item, depth + 1))
    }
    if (typeof data === 'object') {
      try {
        if (
          data instanceof Uint8Array ||
          (typeof Buffer !== 'undefined' && Buffer.isBuffer(data))
        ) {
          return `[Binary Data, length: ${data.length}]`
        }
      } catch {
        /* ignore */
      }
      const sanitized: any = {}
      const keys = Object.keys(data)
      const keysToProcess = keys.length > 50 ? keys.slice(0, 50) : keys
      for (const key of keysToProcess) {
        sanitized[key] = this.sanitizeData(data[key], depth + 1)
      }
      if (keys.length > 50) {
        sanitized['...'] = `[对象其余 ${keys.length - 50} 个属性已省略]`
      }
      return sanitized
    }
    return data
  }

  /**
   * 格式化数据用于控制台输出（将对象转为带换行缩进的 JSON）
   */
  private formatDataForOutput(data: any): string {
    if (data === null || data === undefined) return ''
    if (typeof data !== 'object') return String(data)
    if (data instanceof Error || data instanceof Date || data instanceof RegExp) return String(data)
    return JSON.stringify(data, null, 2)
  }

  /**
   * 控制台输出日志
   */
  private logToConsole(logEntry: LogEntry): void {
    const levelName = LogLevel[logEntry.level]
    const timestamp = logEntry.timestamp.toTimeString().slice(3, 8)
    const formattedData = this.formatDataForOutput(logEntry.data)

    if (this.config.enableStructuredLogging) {
      console.log(this.formatConsolePrefix(logEntry, timestamp, levelName), formattedData)
    } else {
      console.log(this.formatConsolePrefix(logEntry, timestamp, levelName))
    }
  }

  /**
   * 格式化彩色控制台日志前缀（时间戳 + 级别 + 分类）
   */
  private formatConsolePrefix(logEntry: LogEntry, timestamp: string, levelName: string): string {
    const reset = '\x1b[0m'
    const levelColor =
      logEntry.level === LogLevel.ERROR
        ? '\x1b[31m'
        : logEntry.level === LogLevel.WARN
          ? '\x1b[33m'
          : logEntry.level === LogLevel.DEBUG
            ? '\x1b[90m'
            : '\x1b[32m'
    const categoryColor = LogCategoryColors[logEntry.category as LogCategory] || '\x1b[37m'

    return `${timestamp} ${levelColor}[${levelName}]${reset} ${categoryColor}[${logEntry.category}]${reset} ${logEntry.message}`
  }

  /**
   * 文件输出日志（IO-07: 入队内存缓冲，256 条或 100ms 异步批量落盘，单写者队列串行）
   */
  private logToFile(logEntry: LogEntry): void {
    try {
      let logLine: string

      if (this.config.enableStructuredLogging) {
        logLine = JSON.stringify(logEntry) + '\n'
      } else {
        const levelName = LogLevel[logEntry.level]
        const timestamp = logEntry.timestamp.toISOString()
        logLine = `[${timestamp}] [${levelName}] [${logEntry.category}] ${logEntry.message}\n`

        if (logEntry.data) {
          logLine += `Data: ${JSON.stringify(logEntry.data)}\n`
        }

        if (logEntry.stack) {
          logLine += `Stack: ${logEntry.stack}\n`
        }

        logLine += '\n'
      }

      if (this.writeBuffer.length >= LoggingService.MAX_BUFFER_SIZE) {
        this.writeBuffer.shift()
        this.droppedBufferCount++
        process.stderr.write(
          `[LoggingService] 日志缓冲已达上限(${LoggingService.MAX_BUFFER_SIZE})，已丢弃最旧日志，累计丢弃: ${this.droppedBufferCount}\n`
        )
      }

      this.writeBuffer.push(logLine)

      if (this.writeBuffer.length >= LoggingService.BATCH_SIZE) {
        if (this.flushTimer) {
          clearTimeout(this.flushTimer)
          this.flushTimer = null
        }
        void this.scheduleAsyncFlush()
      } else if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null
          void this.scheduleAsyncFlush()
        }, LoggingService.FLUSH_INTERVAL_MS)
        this.flushTimer.unref?.()
      }
    } catch (error) {
      console.error('写入日志文件失败:', error)
    }
  }

  /**
   * 调度单写者异步批量刷盘
   */
  private scheduleAsyncFlush(): Promise<void> {
    this.writeQueuePromise = this.writeQueuePromise.then(() => this.drainBufferAsync())
    return this.writeQueuePromise
  }

  /**
   * 单写者队列串行消费缓冲并执行异步落盘与轮转
   */
  private async drainBufferAsync(): Promise<void> {
    while (this.writeBuffer.length > 0) {
      const batch = this.writeBuffer.splice(0, LoggingService.BATCH_SIZE)
      this.batchSequence++
      this.inFlightLines = batch

      try {
        await fs.promises.mkdir(path.dirname(this.config.filePath), { recursive: true })
        await fs.promises.appendFile(this.config.filePath, batch.join(''), 'utf8')
        this.inFlightLines = []

        const stats = await fs.promises.stat(this.config.filePath)
        if (stats.size > this.config.maxFileSize) {
          await this.rotateLogFileAsync()
        }
      } catch (error) {
        this.inFlightLines = []
        console.error('写入日志文件失败:', error)
      }
    }
  }

  /**
   * 异步等待当前队列所有已入队日志落盘
   */
  public async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    await this.scheduleAsyncFlush()
  }

  /**
   * 同步刷盘（退出路径专用）：合并未确认的在途批次与当前缓冲，允许重复、不允许丢失
   */
  public flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }

    const linesToFlush = [...this.inFlightLines, ...this.writeBuffer]
    this.inFlightLines = []
    this.writeBuffer = []

    if (linesToFlush.length === 0) {
      return
    }

    try {
      const logFilePath = this.config.filePath
      const logDir = path.dirname(logFilePath)
      if (this.ensuredLogDir !== logDir) {
        fs.mkdirSync(logDir, { recursive: true })
        this.ensuredLogDir = logDir
      }
      fs.appendFileSync(logFilePath, linesToFlush.join(''), 'utf8')
      const stats = fs.statSync(logFilePath)
      if (stats.size > this.config.maxFileSize) {
        this.rotateLogFile()
      }
    } catch (error) {
      this.ensuredLogDir = null
      console.error('写入日志文件失败:', error)
    }
  }

  /**
   * 获取异步写队列诊断指标（供单测与排障使用）
   */
  public getQueueStats(): {
    buffered: number
    inFlight: number
    droppedCount: number
    lastBatchId: number
  } {
    return {
      buffered: this.writeBuffer.length,
      inFlight: this.inFlightLines.length,
      droppedCount: this.droppedBufferCount,
      lastBatchId: this.batchSequence
    }
  }

  /**
   * 异步轮转日志文件（在单写者队列内执行，杜绝与批量写交错）
   */
  private async rotateLogFileAsync(): Promise<void> {
    const logDir = path.dirname(this.config.filePath)
    const logName = path.basename(this.config.filePath, '.log')

    const oldestFile = path.join(logDir, `${logName}.${this.config.maxFiles}.log`)
    try {
      await fs.promises.unlink(oldestFile)
    } catch (err: any) {
      if (err?.code !== 'ENOENT') throw err
    }

    for (let i = this.config.maxFiles - 1; i >= 1; i--) {
      const oldFile = i === 1 ? this.config.filePath : path.join(logDir, `${logName}.${i}.log`)
      const newFile = path.join(logDir, `${logName}.${i + 1}.log`)
      try {
        await fs.promises.rename(oldFile, newFile)
      } catch (err: any) {
        if (err?.code !== 'ENOENT') throw err
      }
    }
  }

  /**
   * 轮转日志文件
   */
  private rotateLogFile(): void {
    const logDir = path.dirname(this.config.filePath)
    const logName = path.basename(this.config.filePath, '.log')

    // 删除最旧的日志文件
    const oldestFile = path.join(logDir, `${logName}.${this.config.maxFiles}.log`)
    if (fs.existsSync(oldestFile)) {
      fs.unlinkSync(oldestFile)
    }

    // 重命名现有的日志文件
    for (let i = this.config.maxFiles - 1; i >= 1; i--) {
      const oldFile = i === 1 ? this.config.filePath : path.join(logDir, `${logName}.${i}.log`)
      const newFile = path.join(logDir, `${logName}.${i + 1}.log`)

      if (fs.existsSync(oldFile)) {
        fs.renameSync(oldFile, newFile)
      }
    }
  }

  /**
   * 获取日志条目
   */
  public getLogEntries(options?: {
    level?: LogLevel
    category?: string
    startTime?: Date
    endTime?: Date
    limit?: number
    offset?: number
  }): LogEntry[] {
    let filteredLogs = [...this.logEntries]

    // 按级别过滤
    if (options?.level !== undefined) {
      filteredLogs = filteredLogs.filter(log => log.level <= options.level!)
    }

    // 按类别过滤
    if (options?.category !== undefined) {
      filteredLogs = filteredLogs.filter(log => log.category === options.category)
    }

    // 按时间范围过滤
    if (options?.startTime !== undefined) {
      filteredLogs = filteredLogs.filter(log => log.timestamp >= options.startTime!)
    }

    if (options?.endTime !== undefined) {
      filteredLogs = filteredLogs.filter(log => log.timestamp <= options.endTime!)
    }

    // 按偏移量过滤
    if (options?.offset !== undefined && options.offset > 0) {
      filteredLogs = filteredLogs.slice(options.offset)
    }

    // 按数量限制
    if (options?.limit !== undefined) {
      filteredLogs = filteredLogs.slice(0, options.limit)
    }

    return filteredLogs.reverse() // 最新的日志在前
  }

  /**
   * 获取错误日志
   */
  public getErrorLogs(options?: {
    category?: string
    startTime?: Date
    endTime?: Date
    limit?: number
  }): LogEntry[] {
    return this.getLogEntries({
      level: LogLevel.ERROR,
      ...options
    })
  }

  /**
   * 获取日志统计信息
   */
  public getLogStatistics(): {
    total: number
    byLevel: Record<string, number>
    byCategory: Record<string, number>
    recentErrors: LogEntry[]
  } {
    const byLevel: Record<string, number> = {}
    const byCategory: Record<string, number> = {}

    // 初始化统计
    Object.values(LogLevel).forEach(level => {
      if (typeof level === 'number') {
        byLevel[LogLevel[level]] = 0
      }
    })

    // 统计日志
    this.logEntries.forEach(log => {
      const levelName = LogLevel[log.level]
      byLevel[levelName] = (byLevel[levelName] || 0) + 1
      byCategory[log.category] = (byCategory[log.category] || 0) + 1
    })

    // 获取最近的错误日志
    const recentErrors = this.getErrorLogs({ limit: 10 })

    return {
      total: this.logEntries.length,
      byLevel,
      byCategory,
      recentErrors
    }
  }

  /**
   * 清除日志
   */
  public clearLogs(): void {
    this.logEntries = []
    this.info(LogCategory.LOGGING_SERVICE, '日志已清除')
  }

  /**
   * 清除旧日志
   */
  public clearOldLogs(olderThan: Date): void {
    const beforeCount = this.logEntries.length
    this.logEntries = this.logEntries.filter(log => log.timestamp >= olderThan)
    const afterCount = this.logEntries.length

    this.info(LogCategory.LOGGING_SERVICE, `清除了 ${beforeCount - afterCount} 条旧日志`)
  }

  /**
   * 导出日志到文件
   */
  public exportLogs(
    filePath: string,
    options?: {
      level?: LogLevel
      category?: string
      startTime?: Date
      endTime?: Date
    }
  ): boolean {
    try {
      const logs = this.getLogEntries(options)
      const logContent = logs.map(log => JSON.stringify(log)).join('\n')

      fs.writeFileSync(filePath, logContent, 'utf8')
      this.info(LogCategory.LOGGING_SERVICE, `日志已导出到 ${filePath}`)

      return true
    } catch (error) {
      this.error(LogCategory.LOGGING_SERVICE, `导出日志失败: ${error}`)
      return false
    }
  }

  /**
   * 更新配置
   */
  public updateConfig(config: Partial<typeof this.config>): void {
    const { filePath, ...rest } = config
    if ('filePath' in config) {
      this.customFilePath = this.normalizeCustomFilePath(filePath)
    }
    this.config = this.attachDynamicFilePath({ ...this.config, ...rest })
    this.info(LogCategory.LOGGING_SERVICE, '日志配置已更新')
  }

  /**
   * 获取配置
   */
  public getConfig(): typeof this.config {
    return { ...this.config }
  }

  /**
   * 创建应用错误对象
   */
  public createAppError(
    type: ErrorType,
    code: string,
    message: string,
    details?: any,
    recoverable = true,
    context?: any
  ): AppError {
    return {
      type,
      code,
      message,
      details,
      timestamp: new Date(),
      recoverable,
      context
    }
  }

  /**
   * 包装异步函数以添加错误处理和日志记录
   */
  public wrapAsyncFunction<T>(
    fn: () => Promise<T>,
    category: LogCategory,
    context?: any
  ): Promise<T> {
    return fn().catch(error => {
      const appError = this.createAppError(
        ErrorType.SYSTEM,
        'ASYNC_FUNCTION_ERROR',
        error instanceof Error ? error.message : String(error),
        error,
        true,
        context
      )

      this.logAppError(appError)
      throw error
    })
  }

  /**
   * 包装同步函数以添加错误处理和日志记录
   */
  public wrapSyncFunction<T>(fn: () => T, category: LogCategory, context?: any): T {
    try {
      return fn()
    } catch (error) {
      const appError = this.createAppError(
        ErrorType.SYSTEM,
        'SYNC_FUNCTION_ERROR',
        error instanceof Error ? error.message : String(error),
        error,
        true,
        context
      )

      this.logAppError(appError)
      throw error
    }
  }
}

// 导出单例实例
export const loggingService = LoggingService.getInstance()
