/**
 * 批量清理删除事件抑制注册表
 *
 * 批量清理工作台一次性将大量文件移入回收站时，duplicate-trash / duplicate-fix-executor
 * 会逐文件立即解绑数据库记录；若不抑制 chokidar 随后涌入的大量 unlink 事件，
 * FileWatcherService 会对每个已删文件重复触发主文件 + 8 个伴生文件的同步 SQLite 查询
 * 及高频 directory-files-updated 广播，造成主进程事件循环饥饿与界面卡顿。
 */

const suppressedPaths = new Map<string, number>()

const DEFAULT_SUPPRESS_TTL_MS = 15_000
const PRUNE_THRESHOLD = 2048

function pruneExpired(now: number): void {
  for (const [p, expireAt] of suppressedPaths.entries()) {
    if (expireAt <= now) {
      suppressedPaths.delete(p)
    }
  }
}

/** 标记指定路径在短时间窗口内由应用内部批量删除，跳过 FileWatcher 重复 unlink 处理 */
export function suppressDeletedPath(
  filePath: string,
  ttlMs: number = DEFAULT_SUPPRESS_TTL_MS
): void {
  if (!filePath) return
  const now = Date.now()
  if (suppressedPaths.size >= PRUNE_THRESHOLD) {
    pruneExpired(now)
  }
  suppressedPaths.set(filePath, now + ttlMs)
}

/** 查询指定路径是否处于应用内部批量删除抑制窗口内（不消费，兼容同一路径多次 OS 事件） */
export function isDeletedPathSuppressed(filePath: string): boolean {
  const expireAt = suppressedPaths.get(filePath)
  if (expireAt === undefined) return false
  if (expireAt <= Date.now()) {
    suppressedPaths.delete(filePath)
    return false
  }
  return true
}

/** 仅用于单测重置抑制状态 */
export function clearDeletedPathSuppressionForTest(): void {
  suppressedPaths.clear()
}
