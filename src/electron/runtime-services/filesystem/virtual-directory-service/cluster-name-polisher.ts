import { LogCategory, logger, SENTINEL_NAMES } from '@firefly/shared'
import { t } from '@app/languages'
import { llmGatewayService } from '../../llm/llm-gateway-service'

export interface PolishDirectorySkeletonInput {
  id: string
  parentId: string
  currentName: string
  fileCount: number
  topKeywords?: string[]
  sampleFileNames?: string[]
}

export interface PolishClusterNamesRequest {
  directories: PolishDirectorySkeletonInput[]
  prompt?: string
  excludedDirIds?: string[]
}

export interface PolishClusterNamesResponse {
  success: boolean
  renames: Record<string, string>
  payloadBytes?: number
  error?: string
}

const MAX_POLISH_DIRECTORIES = 50
const MAX_PAYLOAD_BYTES = 4096
const ILLEGAL_PATH_CHARS_REGEX = /[\/\\:*?"<>|\x00-\x1f]/g

/**
 * 构建轻量目录骨架摘要并严格控制序列化体积 < 4 KB (V3 §4.2 / AC-5)
 */
export function buildPolishPayload(
  directories: PolishDirectorySkeletonInput[],
  prompt?: string,
  excludedDirIds: string[] = []
): { items: PolishDirectorySkeletonInput[]; payloadJson: string; payloadBytes: number } {
  const excludedSet = new Set(excludedDirIds)
  const eligible = directories
    .filter(
      d =>
        d.id &&
        !excludedSet.has(d.id) &&
        d.id !== '__unclassified__' &&
        d.currentName !== SENTINEL_NAMES.UNCLASSIFIED
    )
    .sort((a, b) => b.fileCount - a.fileCount || a.id.localeCompare(b.id))
    .slice(0, MAX_POLISH_DIRECTORIES)
    .map(d => ({
      id: d.id,
      parentId: d.parentId || '',
      currentName: d.currentName,
      fileCount: d.fileCount,
      topKeywords: (d.topKeywords || []).slice(0, 5),
      sampleFileNames: (d.sampleFileNames || []).slice(0, 3).map(n => n.slice(0, 32))
    }))

  const trimmedPrompt = (prompt || '').trim().slice(0, 120)
  const items = [...eligible]

  const serialize = (list: PolishDirectorySkeletonInput[]) =>
    JSON.stringify({
      prompt: trimmedPrompt || undefined,
      directories: list.map(d => ({
        id: d.id,
        name: d.currentName,
        count: d.fileCount,
        kw: d.topKeywords?.length ? d.topKeywords : undefined,
        files: d.sampleFileNames?.length ? d.sampleFileNames : undefined
      }))
    })

  let payloadJson = serialize(items)
  while (Buffer.byteLength(payloadJson, 'utf8') >= MAX_PAYLOAD_BYTES && items.length > 1) {
    // 优先裁剪示例文件名与关键词，若仍超限再缩减末尾小目录
    let trimmedAny = false
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].sampleFileNames && items[i].sampleFileNames!.length > 0) {
        items[i].sampleFileNames = []
        trimmedAny = true
        break
      }
      if (items[i].topKeywords && items[i].topKeywords!.length > 0) {
        items[i].topKeywords = []
        trimmedAny = true
        break
      }
    }
    if (!trimmedAny) {
      items.pop()
    }
    payloadJson = serialize(items)
  }

  return {
    items,
    payloadJson,
    payloadBytes: Buffer.byteLength(payloadJson, 'utf8')
  }
}

/**
 * 严格后置清洗器 (V3 §4.2 / AC-5)：
 * 1. 跳过 excludedDirIds（用户手动重命名目录）与 SENTINEL_NAMES.UNCLASSIFIED；
 * 2. 丢弃不存在的 dirId；
 * 3. 剥离非法路径字符 / \ : * ? " < > | 并限制 2~16 字符；
 * 4. 同父级下重名碰撞时保留首个、冲突项回退原名。
 */
export function sanitizePolishedRenames(
  rawRenames: Record<string, unknown>,
  allDirectories: PolishDirectorySkeletonInput[],
  excludedDirIds: string[] = []
): Record<string, string> {
  const excludedSet = new Set(excludedDirIds)
  const dirById = new Map<string, PolishDirectorySkeletonInput>()
  for (const d of allDirectories) {
    dirById.set(d.id, d)
  }

  // 预登记每个父级下不可被撞名的目录名（被排除/受保护的目录名）
  const usedNamesByParent = new Map<string, Set<string>>()
  const ensureParentSet = (parentId: string) => {
    let set = usedNamesByParent.get(parentId)
    if (!set) {
      set = new Set<string>()
      usedNamesByParent.set(parentId, set)
    }
    return set
  }

  for (const d of allDirectories) {
    if (
      excludedSet.has(d.id) ||
      d.id === '__unclassified__' ||
      d.currentName === SENTINEL_NAMES.UNCLASSIFIED ||
      !(d.id in rawRenames)
    ) {
      ensureParentSet(d.parentId || '').add(d.currentName)
    }
  }

  const sanitized: Record<string, string> = {}
  let rejectedInvalidCount = 0
  let rejectedCollisionCount = 0

  for (const [dirId, rawVal] of Object.entries(rawRenames)) {
    const entry = dirById.get(dirId)
    if (!entry) {
      rejectedInvalidCount++
      continue
    }
    if (
      excludedSet.has(dirId) ||
      dirId === '__unclassified__' ||
      entry.currentName === SENTINEL_NAMES.UNCLASSIFIED
    ) {
      rejectedInvalidCount++
      continue
    }
    if (typeof rawVal !== 'string') {
      rejectedInvalidCount++
      continue
    }

    const cleaned = rawVal.replace(ILLEGAL_PATH_CHARS_REGEX, '').replace(/\s+/g, ' ').trim()
    const charLen = Array.from(cleaned).length
    if (charLen < 2 || charLen > 16) {
      rejectedInvalidCount++
      continue
    }
    if (cleaned === SENTINEL_NAMES.UNCLASSIFIED) {
      rejectedInvalidCount++
      continue
    }

    const siblingSet = ensureParentSet(entry.parentId || '')
    if (siblingSet.has(cleaned)) {
      // 同父级下重名碰撞：保留首个，冲突项回退原名
      siblingSet.add(entry.currentName)
      rejectedCollisionCount++
      continue
    }

    siblingSet.add(cleaned)
    if (cleaned !== entry.currentName) {
      sanitized[dirId] = cleaned
    }
  }

  if (rejectedInvalidCount > 0 || rejectedCollisionCount > 0) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      `[SmartClusterPolish] 润色结果清洗拦截: 非法/受保护项=${rejectedInvalidCount}, 同父级撞名=${rejectedCollisionCount}`
    )
  }

  return sanitized
}

function parseJsonRenames(text: string): Record<string, unknown> | null {
  const cleaned = (text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  if (!cleaned) return null
  try {
    const parsed = JSON.parse(cleaned)
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.renames &&
      typeof parsed.renames === 'object'
    ) {
      return parsed.renames as Record<string, unknown>
    }
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(cleaned.slice(start, end + 1))
        if (
          parsed &&
          typeof parsed === 'object' &&
          parsed.renames &&
          typeof parsed.renames === 'object'
        ) {
          return parsed.renames as Record<string, unknown>
        }
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * 调用统一生成式 AI 网关润色目录名称（纯重命名，不改变文件归属与树结构）
 */
export async function polishClusterDirectoryNames(
  req: PolishClusterNamesRequest,
  customCompletion?: (prompt: string) => Promise<string>
): Promise<PolishClusterNamesResponse> {
  const directories = req.directories || []
  const excludedDirIds = req.excludedDirIds || []
  if (directories.length === 0) {
    return { success: true, renames: {}, payloadBytes: 0 }
  }

  const { items, payloadJson, payloadBytes } = buildPolishPayload(
    directories,
    req.prompt,
    excludedDirIds
  )
  if (items.length === 0) {
    return { success: true, renames: {}, payloadBytes }
  }

  const systemPrompt =
    'You are a file-organization naming assistant. Given a JSON list of clustered folder summaries, propose concise, natural, human-readable folder names (2 to 16 chars, no path separators like / \\ : * ? " < > |). Keep the language consistent with the existing names and user prompt. Return ONLY valid JSON in the exact format {"renames": {"<id>": "<newName>"}}.'

  try {
    let rawOutput = ''
    if (customCompletion) {
      rawOutput = await customCompletion(payloadJson)
    } else {
      const snapshot = llmGatewayService.getSnapshot()
      if (snapshot.effectiveMode === 'disabled') {
        return {
          success: false,
          renames: {},
          payloadBytes,
          error: t('AI 文本模型未就绪，请先在设置中启用本地或云端模型')
        }
      }
      const res = await llmGatewayService.chatCompletion({
        taskId: 'short-name',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: payloadJson }
        ],
        responseFormat: 'json',
        temperature: 0.2,
        maxTokens: 1024
      })
      rawOutput = res.content || ''
    }

    const parsedRenames = parseJsonRenames(rawOutput)
    if (!parsedRenames) {
      logger.warn(
        LogCategory.FILE_ORGANIZATION,
        '[SmartClusterPolish] AI 返回非合法 JSON，已保持原目录名'
      )
      return {
        success: false,
        renames: {},
        payloadBytes,
        error: t('AI 返回格式异常，已保留原目录名称')
      }
    }

    const sanitized = sanitizePolishedRenames(parsedRenames, directories, excludedDirIds)
    return {
      success: true,
      renames: sanitized,
      payloadBytes
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    logger.warn(LogCategory.FILE_ORGANIZATION, `[SmartClusterPolish] 目录名润色失败: ${msg}`)
    return {
      success: false,
      renames: {},
      payloadBytes,
      error: t('目录名优化服务暂不可用，已保留原目录名')
    }
  }
}
