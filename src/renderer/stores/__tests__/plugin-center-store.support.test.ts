import { describe, it, expect } from 'vitest'
import { formatPluginErrorMessage, getPluginErrorMessages } from '../plugin-center-store.support'

const REAL_COREML_ERROR =
  "HTTP 400: Bad Request - Non-zero status code returned while running 6359847062288366224_CoreML_6359847062288366224_0 node. Name:'CoreMLExecutionProvider_6359847062288366224_CoreML_6359847062288366224_0_0' Status Message: coreml_execution_provider.cc:222 operator() Input (video_features) has a dynamic shape ({-1,512}) but the runtime shape ({0,512}) has zero elements. This is not supported by the CoreML EP."

const SMOKE_FALLBACK_TEXT =
  '本地智能引擎自检未通过，请点击重试；如仍失败可返回上一步换一种安装方式或重启软件再试'

const FORBIDDEN_JARGON = [
  'CoreML',
  'CoreMLExecutionProvider',
  'ExecutionProvider',
  'onnxruntime',
  'video_features',
  'Status Message',
  'Non-zero status code',
  'HTTP 400',
  'HTTP 500',
  'HTTP 503',
  'HTTP 404',
  'HTTP/1.1',
  'HTTP/2',
  'internal_inference_error',
  'hardware_ep_runtime_failed',
  'dml_runtime_failed',
  'ORT_INIT_FAILED',
  'UND_ERR_SOCKET',
  'AbortError',
  'Error invoking remote method',
  'ModelUnavailable'
]

function expectZeroJargon(output: string): void {
  expect(output.trim().length).toBeGreaterThan(0)
  for (const term of FORBIDDEN_JARGON) {
    expect(output.toLowerCase()).not.toContain(term.toLowerCase())
  }
}

describe('plugin-center-store.support / formatPluginErrorMessage 四级零黑话拦截', () => {
  describe('第一优先级：高精 AEAD 解密早退（防 HTTP_503 抢跑误吞）', () => {
    it('对 { code: HTTP_503, errorCode: AEAD_DECRYPT_FAILED } 优先命中解密失败专用引导', () => {
      const messages = getPluginErrorMessages()
      const output = formatPluginErrorMessage({
        code: 'HTTP_503',
        errorCode: 'AEAD_DECRYPT_FAILED',
        message: '插件安装自检失败'
      })
      expect(output).toBe(messages.AEAD_DECRYPT_FAILED)
      expectZeroJargon(output)
    })

    it('对 HTTP 503: AEAD_DECRYPT_FAILED 与各类 AEAD 解密标识均优先命中解密失败引导', () => {
      const messages = getPluginErrorMessages()
      const cases: unknown[] = [
        'HTTP 503: AEAD_DECRYPT_FAILED',
        new Error('HTTP 503: AEAD_DECRYPT_FAILED'),
        'AEAD_DECRYPT_FAILED',
        { errorCode: 'DECRYPT_FAILED', message: 'HTTP 500: Internal Server Error' },
        new Error('AeadDecryptFailed: key version mismatch'),
        '容器解密失败：密钥版本不匹配'
      ]
      for (const input of cases) {
        const output = formatPluginErrorMessage(input)
        expect(output).toBe(messages.AEAD_DECRYPT_FAILED)
        expectZeroJargon(output)
      }
    })
  })

  describe('第二优先级：结构化错误码与 ModelUnavailable 差异化引导', () => {
    it('ModelUnavailable (model_missing) 与 ModelUnavailable (model_load_failed) 输出差异化大白话引导', () => {
      const messages = getPluginErrorMessages()
      const missingOut = formatPluginErrorMessage('ModelUnavailable (model_missing)')
      const loadFailedOut = formatPluginErrorMessage('ModelUnavailable (model_load_failed)')

      expect(missingOut).toBe(messages.MODEL_MISSING)
      expect(loadFailedOut).toBe(messages.MODEL_LOAD_FAILED)
      expect(missingOut).not.toBe(loadFailedOut)
      expectZeroJargon(missingOut)
      expectZeroJargon(loadFailedOut)
    })

    it('支持从 errObj.errorCode 查表（当 errObj.code 缺失或未注册时不被 ?? 丢弃）', () => {
      const messages = getPluginErrorMessages()
      expect(
        formatPluginErrorMessage({ code: 'UNREGISTERED_CODE', errorCode: 'MODEL_MISSING' })
      ).toBe(messages.MODEL_MISSING)
      expect(formatPluginErrorMessage({ errorCode: 'MODEL_LOAD_FAILED' })).toBe(
        messages.MODEL_LOAD_FAILED
      )
    })

    it('ModelUnavailable (UNKNOWN_CODE) 未命中码表时落入第三优先级整句拦截', () => {
      const output = formatPluginErrorMessage('ModelUnavailable (UNKNOWN_CODE)')
      expect(output).toBe(SMOKE_FALLBACK_TEXT)
      expectZeroJargon(output)
    })

    it('全部目录校验错误码（含 NESTED_PATH_FORBIDDEN / PATH_ILLEGAL_CHAR / EMPTY_PATH）均命中大白话映射，绝不回落为 UNKNOWN_ERROR', () => {
      const messages = getPluginErrorMessages()
      const dirErrorCodes = [
        'EMPTY_PATH',
        'PATH_NOT_ABSOLUTE',
        'UNC_PATH_FORBIDDEN',
        'PATH_NOT_ASCII',
        'PATH_HAS_WHITESPACE',
        'PATH_ILLEGAL_CHAR',
        'PATH_RESERVED_DEVICE_NAME',
        'PATH_TOO_LONG',
        'SYSTEM_DIR_FORBIDDEN',
        'NESTED_PATH_FORBIDDEN',
        'SAME_AS_CURRENT',
        'PATH_NOT_A_DIRECTORY',
        'PATH_NOT_WRITABLE',
        'INSUFFICIENT_SPACE',
        'DIR_CHANGE_GATE_ACTIVE',
        'DISK_FULL_DURING_MIGRATION',
        'MIGRATION_CANCELLED',
        'MIGRATION_NOT_CANCELLABLE',
        'HASH_MISMATCH',
        'SYMLINK_REJECTED',
        'TARGET_MODULE_LOCKED',
        'NETWORK_TIMEOUT',
        'ILLEGAL_PATH_FORMAT',
        'PATH_TRAVERSAL_DETECTED'
      ]

      for (const code of dirErrorCodes) {
        const output = formatPluginErrorMessage({ code })
        expect(output).not.toBe(messages.UNKNOWN_ERROR)
        expectZeroJargon(output)
      }
      expect(formatPluginErrorMessage({ code: 'NESTED_PATH_FORBIDDEN' })).toContain(
        '子文件夹或上级文件夹'
      )
      expect(formatPluginErrorMessage({ code: 'PATH_ILLEGAL_CHAR' })).toContain('特殊字符')
    })
  })

  describe('第三优先级：ORT/EP/HTTP/传输层/IPC 异常整句拦截', () => {
    it('完整拦截 macOS 实机 CoreML 零元素张量报错串，零工程黑话残留', () => {
      const output = formatPluginErrorMessage(new Error(REAL_COREML_ERROR))
      expect(output).toBe(SMOKE_FALLBACK_TEXT)
      expectZeroJargon(output)
    })

    it('拦截 ORT/EP/HTTP/传输层/IPC 各类底层报错串', () => {
      const smokeInterceptCases: unknown[] = [
        'HTTP 500: internal_inference_error',
        'HTTP/1.1 500',
        'HTTP/2 503',
        'HTTP/1.1 404 Not Found',
        'request failed: HTTP 500: Internal Server Error',
        'Request failed with status code 500',
        '安装失败（HTTP 400 已重试 3 次）',
        'HTTP 404',
        'HTTP 503',
        'UND_ERR_SOCKET',
        'other side closed',
        'socket hang up',
        'AbortError: The operation was aborted',
        "Error invoking remote method 'modular-resource:smoke-test': Error: unexpected native failure",
        'ORT_INIT_FAILED: failed to initialize session',
        'hardware_ep_runtime_failed',
        'dml_runtime_failed'
      ]

      for (const input of smokeInterceptCases) {
        const output = formatPluginErrorMessage(input)
        expect(output).toBe(SMOKE_FALLBACK_TEXT)
        expectZeroJargon(output)
      }
    })

    it('拦截 fetch failed / ECONNRESET 等网络异常并输出零黑话提示', () => {
      const messages = getPluginErrorMessages()
      for (const input of ['fetch failed', 'ECONNRESET', 'ETIMEDOUT']) {
        const output = formatPluginErrorMessage(new Error(input))
        expect(output).toBe(messages.NETWORK_ERROR)
        expectZeroJargon(output)
      }
    })
  })

  describe('末级纵深防御与负向零误伤验收', () => {
    it('末级命中底层技术词时整句回落为通用大白话引导（不做词级挖空拼接）', () => {
      const messages = getPluginErrorMessages()
      expect(formatPluginErrorMessage('检测到未知 ONNX 算子异常')).toBe(messages.UNKNOWN_ERROR)
      expect(formatPluginErrorMessage('校验 SHA-256 摘要不通过')).toBe(messages.UNKNOWN_ERROR)
      expect(formatPluginErrorMessage('DirectML 设备初始化异常')).toBe(messages.UNKNOWN_ERROR)
      expect(formatPluginErrorMessage('CoreML 图编译失败')).toBe(messages.UNKNOWN_ERROR)
    })

    it('负向用例：含 IMPORT/EXPORT/REPORT/PORT 及业务 JSON/token 文案零误伤且无 SyntaxError', () => {
      const safeBusinessMessages = [
        '无法完成 IMPORT 操作，请稍后重试',
        'EXPORT 目录未就绪，请重新选择',
        '生成 REPORT 失败，请检查权限',
        '本地 PORT 配置冲突，请更换后重试',
        '无法解析 JSON 文件',
        '登录 token 已过期'
      ]

      for (const msg of safeBusinessMessages) {
        expect(() => formatPluginErrorMessage(msg)).not.toThrow()
        expect(formatPluginErrorMessage(msg)).toBe(msg)
      }
    })

    it('负向用例：经 Electron IPC 包装的正常中文业务提示剥离前缀后原样保留，不被误劫持为自检失败', () => {
      const ipcChineseBusinessErr = new Error(
        "Error invoking remote method 'modular-resource:import-offline-package': Error: 所选离线包版本不兼容，请下载最新版"
      )
      expect(formatPluginErrorMessage(ipcChineseBusinessErr)).toBe(
        '所选离线包版本不兼容，请下载最新版'
      )
    })
  })
})
