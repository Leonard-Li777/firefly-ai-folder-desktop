import '../../pro/tests/unit/mocks/electron-mock'
import { describe, expect, it, vi } from 'vitest'

import { VirtualDirectoryService } from '@/electron/runtime-services/filesystem/virtual-directory-service/VirtualDirectoryService'
import { RecentDecisionTraceVault } from '@/electron/runtime-services/filesystem/virtual-directory-service/recent-decision-trace-vault'

describe('VirtualDirectoryService.mergeOrganizeDecisionTraces', () => {
  it('uses this.db instead of non-existent this.getDatabase() and executes immediate transaction cleanly', async () => {
    const immediateSpy = vi.fn()
    const fakeDb = {
      transaction: vi.fn((fn: () => void) => {
        const wrapper = Object.assign(() => fn(), {
          immediate: () => {
            immediateSpy()
            fn()
          }
        })
        return wrapper
      })
    }

    const fakeService = Object.create(VirtualDirectoryService.prototype) as any
    fakeService._vdirWriteLocks = new Map<number, Promise<void>>()
    Object.defineProperty(fakeService, 'db', {
      get: () => fakeDb,
      configurable: true
    })

    const vault = new RecentDecisionTraceVault()
    const res = await fakeService.mergeOrganizeDecisionTraces({
      workspaceId: 1,
      virtualDirectoryId: 42,
      commitTaskId: 'task-test-1',
      commitRunSeq: 1,
      rows: [
        {
          fileId: 101,
          relativePath: 'Google Chrome.lnk',
          targetFolder: '01-常用软件快捷方式/上网与下载工具'
        }
      ],
      vault
    })

    expect(fakeDb.transaction).toHaveBeenCalledTimes(1)
    expect(immediateSpy).toHaveBeenCalledTimes(1)
    expect(res[101]).toEqual({ status: 'skipped_not_found' })
  })
})
