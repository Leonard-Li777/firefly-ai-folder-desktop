import { readFileSync } from 'node:fs'
import path from 'node:path'

export const ENGINE_BRIDGE_SERVICE_FILES = [
  'engine-bridge-base.ts',
  'engine-bridge-stream.ts',
  'engine-bridge-lifecycle.ts',
  'engine-bridge-service.ts'
] as const

/**
 * 读取 engine-bridge-service 4 层拆分源码并规范化行尾为 LF，
 * 供静态源码契约护栏单测统一使用（避免多文件各自硬编码清单及 CRLF 差异）。
 */
export function readEngineBridgeServiceSources(testDir: string): string {
  const serviceDir = path.resolve(testDir, '..', 'engine-bridge-service')
  return ENGINE_BRIDGE_SERVICE_FILES.map(file =>
    readFileSync(path.join(serviceDir, file), 'utf-8').replace(/\r\n/g, '\n')
  ).join('\n')
}

/**
 * 截取指定方法签名到下一个同级 `\n  }\n` 之间的方法体（兼容 private/protected 与 CRLF 规范化）。
 */
export function extractEngineBridgeMethodBody(source: string, signature: string): string {
  const normalized = source.replace(/\r\n/g, '\n')
  let start = normalized.indexOf(signature)
  if (start === -1 && signature.startsWith('private ')) {
    start = normalized.indexOf(signature.replace(/^private /, 'protected '))
  }
  if (start === -1) {
    throw new Error(`未找到方法签名：${signature}`)
  }
  const end = normalized.indexOf('\n  }\n', start)
  if (end <= start) {
    throw new Error(`未找到方法体结尾：${signature}`)
  }
  return normalized.slice(start, end)
}
