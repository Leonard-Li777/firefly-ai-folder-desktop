import Database from 'better-sqlite3'
import { SavedVirtualDirectory } from '@firefly/types'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'

export class PersistenceManager {
  constructor(private db: Database.Database) {}

  private resolveWorkspaceId(workspaceDirectoryPath: string): number | null {
    const dirRow = this.db
      .prepare('SELECT workspace_id FROM workspace_directories WHERE path = ?')
      .get(workspaceDirectoryPath) as { workspace_id: number } | undefined
    if (dirRow?.workspace_id != null) return dirRow.workspace_id
    const wsRow = this.db
      .prepare('SELECT workspace_id FROM workspaces WHERE path = ? COLLATE NOCASE')
      .get(workspaceDirectoryPath) as { workspace_id: number } | undefined
    return wsRow?.workspace_id ?? null
  }

  async saveDirectory(
    directory: SavedVirtualDirectory,
    workspaceDirectoryPath: string
  ): Promise<void> {
    const workspaceId = this.resolveWorkspaceId(workspaceDirectoryPath)
    if (workspaceId === null)
      throw new Error(t('工作目录不存在: {workspaceDirectoryPath}', { workspaceDirectoryPath }))

    const numericId =
      typeof directory.id === 'number' && Number.isInteger(directory.id)
        ? directory.id
        : typeof directory.id === 'string' && /^\d+$/.test(directory.id)
          ? Number(directory.id)
          : null

    const numericParentId =
      typeof directory.parentId === 'number' && Number.isInteger(directory.parentId)
        ? directory.parentId
        : typeof directory.parentId === 'string' && /^\d+$/.test(directory.parentId)
          ? Number(directory.parentId)
          : null

    if (numericId !== null) {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO virtual_directories (id, name, description, filters, parent_id, workspace_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      stmt.run(
        numericId,
        directory.name,
        directory.description || null,
        JSON.stringify(directory.filter),
        numericParentId,
        workspaceId,
        directory.createdAt.toISOString(),
        directory.updatedAt.toISOString()
      )
    } else {
      const stmt = this.db.prepare(`
        INSERT OR REPLACE INTO virtual_directories (name, description, filters, parent_id, workspace_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const info = stmt.run(
        directory.name,
        directory.description || null,
        JSON.stringify(directory.filter),
        numericParentId,
        workspaceId,
        directory.createdAt.toISOString(),
        directory.updatedAt.toISOString()
      )
      directory.id = String(info.lastInsertRowid)
    }
  }

  async batchSaveDirectories(
    directories: Array<{ name: string; filter: any; path: string[] }>,
    workspaceDirectoryPath: string,
    saveFn: (d: SavedVirtualDirectory) => Promise<any>
  ): Promise<Array<{ name: string; path: string }>> {
    const res: any[] = []
    const workspaceId = this.resolveWorkspaceId(workspaceDirectoryPath)
    if (workspaceId === null) return res
    for (const d of directories) {
      const saved: SavedVirtualDirectory = {
        id: `vdir-${Date.now()}-${Math.random().toString(36).substring(7)}`,
        name: d.name,
        filter: d.filter,
        workspaceId,
        parentId: null,
        createdAt: new Date(),
        updatedAt: new Date()
      }
      await saveFn(saved)
      res.push({ name: d.name, path: d.path.join('/') })
    }
    return res
  }

  async getSavedDirectories(workspaceDirectoryPath?: string): Promise<SavedVirtualDirectory[]> {
    let query = `SELECT id, name, description, filters, parent_id, workspace_id, created_at, updated_at FROM virtual_directories`
    const params: any[] = []
    if (workspaceDirectoryPath) {
      const workspaceId = this.resolveWorkspaceId(workspaceDirectoryPath)
      if (workspaceId === null) return []
      query += ' WHERE workspace_id = ?'
      params.push(workspaceId)
    }
    query += ' ORDER BY created_at DESC'
    const directories = this.db.prepare(query).all(...params) as any[]
    return directories.map(dir => ({
      id: dir.id,
      name: dir.name,
      description: dir.description || undefined,
      filter: JSON.parse(dir.filters),
      parentId: dir.parent_id || null,
      workspaceId: dir.workspace_id,
      createdAt: new Date(dir.created_at),
      updatedAt: new Date(dir.updated_at)
    }))
  }

  async deleteDirectory(id: string): Promise<any> {
    const dirInfo = this.db
      .prepare('SELECT filters FROM virtual_directories WHERE id = ?')
      .get(id) as any
    this.db.prepare('DELETE FROM virtual_directories WHERE id = ?').run(id)
    return dirInfo
  }

  async renameDirectory(id: string, newName: string): Promise<void> {
    this.db
      .prepare('UPDATE virtual_directories SET name = ?, updated_at = ? WHERE id = ?')
      .run(newName, new Date().toISOString(), id)
  }

  async isFirstVirtualDirectory(workspaceDirectoryPath?: string): Promise<boolean> {
    let query = 'SELECT COUNT(*) as count FROM virtual_directories'
    const params: any[] = []
    if (workspaceDirectoryPath) {
      const workspaceId = this.resolveWorkspaceId(workspaceDirectoryPath)
      if (workspaceId === null) return false
      query += ' WHERE workspace_id = ?'
      params.push(workspaceId)
    }
    return (this.db.prepare(query).get(...params) as any).count === 1
  }
}
