/**
 * 统一判断文件浏览器条目是否为目录类节点（兼容物理 DirectoryItem 与虚拟目录树 VirtualDirectoryNode）。
 *
 * 虚拟目录树节点通常没有 `isDirectory: true` 字段，也没有物理 `path`/`originalPath`，
 * 仅携带 `subdirectories` / `files` 集合；而树内文件节点在构造时会显式标记 `isFile: true`。
 */
export function isDirectoryLikeItem(item: any): boolean {
  if (!item || typeof item !== 'object') return false
  if (item.isFile === true) return false
  if (item.isDirectory === true) return true
  const hasPhysicalPath = Boolean(item.path || item.originalPath)
  if (!hasPhysicalPath && (Array.isArray(item.subdirectories) || Array.isArray(item.files))) {
    return true
  }
  return false
}
