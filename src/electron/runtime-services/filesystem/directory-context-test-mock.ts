import fs from 'node:fs'
import path from 'node:path'
import { logger, LogCategory } from '@firefly/shared'

/**
 * 从模拟数据库中获取目录分析结果（仅限测试/E2E 环境）
 * 独立为纯函数模块以便生产构建（__IS_PROD__ === true && !__FF_E2E__）由 Rollup/Vite DCE 彻底剥离。
 */
export async function getDirectoryContextMockResultFromDB(
  directoryPath: string
): Promise<any | null> {
  const isAllowedEnv =
    (!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) &&
      (process.env.APP_ENV === 'test' || process.env.NODE_ENV === 'test')) ||
    (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)
  if (!isAllowedEnv) return null

  const mockDbPath = process.env.TEST_MOCK_DB_PATH?.trim()
  if (!mockDbPath || !fs.existsSync(mockDbPath)) return null

  logger.debug(
    LogCategory.DIRECTORY_CONTEXT,
    `[测试模式] 正在从模拟数据库尝试获取目录分析结果: ${directoryPath}`
  )

  let db: any = null
  try {
    const Database = require('better-sqlite3')
    db = new Database(mockDbPath, { readonly: true })

    const dirName = path.basename(directoryPath)
    let row = db
      .prepare('SELECT * FROM workspace_directories WHERE path = ?')
      .get(directoryPath) as any

    if (!row) {
      // 尝试通过最后一段路径匹配
      row = db
        .prepare(
          'SELECT * FROM workspace_directories WHERE path LIKE ? AND is_analyzed = 1 LIMIT 1'
        )
        .get(`%${path.sep}${dirName}`) as any
    }

    if (row && row.context_analysis) {
      const analysis = JSON.parse(row.context_analysis)
      logger.debug(
        LogCategory.DIRECTORY_CONTEXT,
        `[测试模式] 成功从模拟数据库获取目录分析结果: ${directoryPath}`
      )
      return analysis
    }

    return null
  } catch (error) {
    logger.warn(
      LogCategory.DIRECTORY_CONTEXT,
      `[测试模式] 从模拟数据库获取目录结果失败: ${error instanceof Error ? error.message : String(error)}`
    )
    return null
  } finally {
    try {
      db?.close()
    } catch {}
  }
}
