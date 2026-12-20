import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  LEGACY_MIGRATION_SENTINEL_FILE,
  runLegacyUserDataMigration,
  type LegacyMigrationFsOps
} from '../legacy-migration-sentinel'
import { writeFileAtomicSync } from '../../infra/fs/atomic-write'

function createRealFsOps(): LegacyMigrationFsOps {
  return {
    exists: fs.existsSync,
    readdir: fs.readdirSync as (p: string) => string[],
    mkdir: fs.mkdirSync,
    stat: fs.statSync,
    copyFile: fs.copyFileSync,
    readFile: fs.readFileSync as (p: string, encoding: 'utf-8') => string,
    writeFile: fs.writeFileSync,
    writeSentinelAtomic: writeFileAtomicSync
  }
}

describe('Ticket 02: migrateLegacyUserDataSync 原子哨兵 (.legacy-migration-v4.done)', () => {
  let tmpRoot: string
  let oldDir: string
  let newDir: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-mig-sentinel-'))
    oldDir = path.join(tmpRoot, 'yonuc-ai-folder')
    newDir = path.join(tmpRoot, 'firefly-ai-folder')
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('命中 .legacy-migration-v4.done 哨兵时 O(1) 返回且 0 次 readdir', () => {
    fs.mkdirSync(newDir, { recursive: true })
    fs.writeFileSync(path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE), '{}', 'utf-8')

    const base = createRealFsOps()
    const readdirSpy = vi.fn(base.readdir)
    const outcome = runLegacyUserDataMigration({
      oldDir,
      newDir,
      currentVersion: '4.5.0',
      fsOps: { ...base, readdir: readdirSpy },
      log: { info: vi.fn(), error: vi.fn() }
    })

    expect(outcome).toBe('sentinel-hit')
    expect(readdirSpy).not.toHaveBeenCalled()
  })

  it('无旧库时跳过迁移并原子写入哨兵，后续启动直接短路', () => {
    const base = createRealFsOps()
    const writeSentinelSpy = vi.fn(base.writeSentinelAtomic)
    const outcome = runLegacyUserDataMigration({
      oldDir,
      newDir,
      currentVersion: '4.5.0',
      fsOps: { ...base, writeSentinelAtomic: writeSentinelSpy },
      log: { info: vi.fn(), error: vi.fn() }
    })

    expect(outcome).toBe('skipped-no-old-db')
    expect(writeSentinelSpy).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE))).toBe(true)
  })

  it('完整迁移成功且大小校验通过后写入哨兵并更新 VERSION', () => {
    fs.mkdirSync(oldDir, { recursive: true })
    fs.writeFileSync(path.join(oldDir, 'yonuc.db'), 'sqlite-bytes-12345', 'utf-8')
    fs.writeFileSync(
      path.join(oldDir, 'yonuc-unified-config.json'),
      JSON.stringify({ app: { VERSION: '3.0.0' } }),
      'utf-8'
    )

    const outcome = runLegacyUserDataMigration({
      oldDir,
      newDir,
      currentVersion: '4.5.0',
      fsOps: createRealFsOps(),
      log: { info: vi.fn(), error: vi.fn() }
    })

    expect(outcome).toBe('migrated')
    expect(fs.existsSync(path.join(newDir, 'firefly.db'))).toBe(true)
    const cfg = JSON.parse(
      fs.readFileSync(path.join(newDir, 'firefly-unified-config.json'), 'utf-8')
    )
    expect(cfg.app.VERSION).toBe('4.5.0')
    expect(fs.existsSync(path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE))).toBe(true)
  })

  it('迁移半途异常绝不写入 .legacy-migration-v4.done 哨兵', () => {
    fs.mkdirSync(oldDir, { recursive: true })
    fs.writeFileSync(path.join(oldDir, 'yonuc.db'), 'sqlite-bytes-12345', 'utf-8')
    fs.writeFileSync(path.join(oldDir, 'yonuc-ai-folder-config.json'), '{}', 'utf-8')

    const base = createRealFsOps()
    const writeSentinelSpy = vi.fn(base.writeSentinelAtomic)
    let copyCalls = 0
    const outcome = runLegacyUserDataMigration({
      oldDir,
      newDir,
      currentVersion: '4.5.0',
      fsOps: {
        ...base,
        copyFile: (src, dest) => {
          copyCalls += 1
          if (copyCalls === 2) {
            throw new Error('ENOSPC: disk full')
          }
          base.copyFile(src, dest)
        },
        writeSentinelAtomic: writeSentinelSpy
      },
      log: { info: vi.fn(), error: vi.fn() }
    })

    expect(outcome).toBe('partial-failure')
    expect(writeSentinelSpy).not.toHaveBeenCalled()
    expect(fs.existsSync(path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE))).toBe(false)
  })
})
