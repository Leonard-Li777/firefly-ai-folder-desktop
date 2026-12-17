import { describe, it, expect, beforeEach, vi } from 'vitest'

const {
  mockGetFfmpegPathAsync,
  mockGetFfprobePathAsync,
  mockToShortPathOnWindowsAsync,
  mockToShortPathOnWindows,
  mockLoggerWarn,
  mockConfigGetValue,
  mockConfigUpdateValue
} = vi.hoisted(() => ({
  mockGetFfmpegPathAsync: vi.fn(),
  mockGetFfprobePathAsync: vi.fn(),
  mockToShortPathOnWindowsAsync: vi.fn(async (p: string) => p),
  mockToShortPathOnWindows: vi.fn((p: string) => p),
  mockLoggerWarn: vi.fn(),
  mockConfigGetValue: vi.fn(() => undefined),
  mockConfigUpdateValue: vi.fn()
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => 'C:\\non-existent-userdata-for-t1-test')
  }
}))

vi.mock('@firefly/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@firefly/shared')>()
  return {
    ...actual,
    getFfmpegPathAsync: mockGetFfmpegPathAsync,
    getFfprobePathAsync: mockGetFfprobePathAsync,
    toShortPathOnWindowsAsync: mockToShortPathOnWindowsAsync,
    toShortPathOnWindows: mockToShortPathOnWindows,
    logger: {
      ...actual.logger,
      warn: mockLoggerWarn,
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn()
    }
  }
})

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: mockConfigGetValue,
      updateValue: mockConfigUpdateValue
    })
  }
}))

vi.mock('../workspace-runtime-context-bus', () => ({
  emitRuntimeContextChange: vi.fn()
}))

import { ffmpegService } from '../ffmpeg-service'
import { LibreOfficeDetector } from '../libreoffice-detector'

describe('Ticket 01: FfmpegService 异步预热、防重入与同步 O(1) 缓存', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ffmpegService.resetForTest()
  })

  it('未初始化冷未命中时 getFfmpegPath / getFfprobePath 仅告警返回 null，不触发同步探测', () => {
    expect(ffmpegService.getFfmpegPath()).toBeNull()
    expect(ffmpegService.getFfprobePath()).toBeNull()
    expect(mockLoggerWarn).toHaveBeenCalledTimes(2)
    expect(mockToShortPathOnWindows).not.toHaveBeenCalled()
  })

  it('initialize() 并行预热 ffmpeg 与 ffprobe，并发调用复用同一 Promise，预热后同步 O(1) 命中', async () => {
    let resolveFfmpeg!: (v: string) => void
    let resolveFfprobe!: (v: string) => void
    mockGetFfmpegPathAsync.mockImplementation(
      () => new Promise<string>(resolve => (resolveFfmpeg = resolve))
    )
    mockGetFfprobePathAsync.mockImplementation(
      () => new Promise<string>(resolve => (resolveFfprobe = resolve))
    )

    const p1 = ffmpegService.initialize()
    const p2 = ffmpegService.initialize()
    expect(p1).toBe(p2)

    expect(mockGetFfmpegPathAsync).toHaveBeenCalledTimes(1)
    expect(mockGetFfprobePathAsync).toHaveBeenCalledTimes(1)

    resolveFfmpeg('C:\\PROGRA~1\\ffmpeg.exe')
    resolveFfprobe('C:\\PROGRA~1\\ffprobe.exe')
    await Promise.all([p1, p2])

    // 同步 O(1) 命中实例缓存
    expect(ffmpegService.getFfmpegPath()).toBe('C:\\PROGRA~1\\ffmpeg.exe')
    expect(ffmpegService.getFfprobePath()).toBe('C:\\PROGRA~1\\ffprobe.exe')
    expect(mockToShortPathOnWindows).not.toHaveBeenCalled()
  })

  it('initialize() 失败后在 finally 清除单飞句柄，允许后续重试成功', async () => {
    mockGetFfmpegPathAsync.mockRejectedValueOnce(new Error('transient probe failure'))
    mockGetFfprobePathAsync.mockResolvedValueOnce('C:\\PROGRA~1\\ffprobe.exe')

    await expect(ffmpegService.initialize()).rejects.toThrow('transient probe failure')

    // 重试应重新触发探测并成功
    mockGetFfmpegPathAsync.mockResolvedValueOnce('C:\\PROGRA~1\\ffmpeg.exe')
    mockGetFfprobePathAsync.mockResolvedValueOnce('C:\\PROGRA~1\\ffprobe.exe')

    await ffmpegService.initialize()
    expect(ffmpegService.getFfmpegPath()).toBe('C:\\PROGRA~1\\ffmpeg.exe')
    expect(ffmpegService.getFfprobePath()).toBe('C:\\PROGRA~1\\ffprobe.exe')
    expect(mockGetFfmpegPathAsync).toHaveBeenCalledTimes(2)
  })
})

describe('Ticket 01: LibreOfficeDetector 异步短路径改造', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Windows 分支走 toShortPathOnWindowsAsync，零同步 toShortPathOnWindows 调用', async () => {
    const detector = new LibreOfficeDetector()
    // 直接桩掉 checkFileExists，命中方法 2 的常见安装路径
    vi.spyOn(detector as any, 'checkFileExists').mockImplementation(
      async (p: string) => p === 'C:\\Program Files\\LibreOffice\\program\\soffice.exe'
    )
    mockToShortPathOnWindowsAsync.mockResolvedValueOnce(
      'C:\\PROGRA~1\\LIBREO~1\\program\\soffice.exe'
    )

    const result = await (detector as any).detectLibreOfficeWindows()

    expect(result).toEqual({
      installed: true,
      path: 'C:\\PROGRA~1\\LIBREO~1\\program\\soffice.exe'
    })
    expect(mockToShortPathOnWindowsAsync).toHaveBeenCalledWith(
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      { pinToToolCache: true }
    )
    expect(mockToShortPathOnWindows).not.toHaveBeenCalled()
  })

  it('macOS 分支移除无效短路径包装，不调用任何 toShortPathOnWindows*', async () => {
    const detector = new LibreOfficeDetector()
    vi.spyOn(detector as any, 'checkFileExists').mockResolvedValue(true)

    const result = await (detector as any).detectLibreOfficeMacOS()

    expect(result.installed).toBe(true)
    expect(result.path).toContain('LibreOffice.app')
    expect(mockToShortPathOnWindows).not.toHaveBeenCalled()
    expect(mockToShortPathOnWindowsAsync).not.toHaveBeenCalled()
  })
})
