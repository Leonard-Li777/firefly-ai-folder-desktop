import React, { useCallback, useEffect, useRef, useState } from 'react'
import type {
  DirectoryPolicyRulePack,
  DirectoryProfileErrorCode,
  DirectoryProfileTopTag,
  DirectoryProfileView
} from '@firefly/types'
import { isPathEqual, isSubPath } from '@firefly/shared'
import { DirectoryProfileOverviewCard } from './DirectoryProfileOverviewCard'
import { DirectoryPolicyEditorSection } from './DirectoryPolicyEditorSection'
import { DirectoryPolicyImportModal } from './DirectoryPolicyImportModal'

export interface DirectoryProfileSectionProps {
  /** 目录路径（未入库冷启动目录也直接传入） */
  dirPath?: string
  analysisResult?: any
  isDirAnalysis?: (res: any) => boolean
  getTagColor?: (index: number) => string
  formatDate?: (date: any) => string
  onRefresh?: () => void
  isUnit?: boolean
  workspaceDirectoryPath?: string
  onSelectTag?: (tag: DirectoryProfileTopTag) => void
  isLightweightModel?: boolean
}

export const DirectoryProfileSection: React.FC<DirectoryProfileSectionProps> = ({
  dirPath: propDirPath,
  analysisResult,
  getTagColor,
  onRefresh,
  isUnit = false,
  workspaceDirectoryPath,
  onSelectTag,
  isLightweightModel = false
}) => {
  const effectiveDirPath = propDirPath || analysisResult?.path || ''
  const [loading, setLoading] = useState(false)
  const [profileView, setProfileView] = useState<DirectoryProfileView | undefined>(undefined)
  const [errorCode, setErrorCode] = useState<DirectoryProfileErrorCode | undefined>(undefined)
  const [importModalOpen, setImportModalOpen] = useState(false)
  const [importInitialText, setImportInitialText] = useState<string | undefined>(undefined)

  // requestId + profileEpoch 单调防切目录串包与过期覆盖
  const requestSeqRef = useRef(0)
  const latestEpochRef = useRef(-1)
  const activeDirRef = useRef(effectiveDirPath)

  useEffect(() => {
    activeDirRef.current = effectiveDirPath
    latestEpochRef.current = -1
    setProfileView(undefined)
    setErrorCode(undefined)
  }, [effectiveDirPath])

  const loadProfileView = useCallback(async () => {
    if (!effectiveDirPath) return
    const api = window.electronAPI as any
    if (!api?.getDirectoryProfileView) return

    const reqId = `dp-${++requestSeqRef.current}`
    const requestedDir = effectiveDirPath
    setLoading(true)
    try {
      const res = await api.getDirectoryProfileView(requestedDir, reqId)
      if (!res) return
      // 严防切目录串包或旧 epoch 覆盖新状态
      if (activeDirRef.current !== requestedDir) return
      if (res.requestId !== reqId) return
      if (typeof res.profileEpoch === 'number' && res.profileEpoch < latestEpochRef.current) {
        return
      }
      if (typeof res.profileEpoch === 'number') {
        latestEpochRef.current = res.profileEpoch
      }
      if (res.errorCode) {
        setErrorCode(res.errorCode)
        setProfileView(undefined)
      } else if (res.view) {
        setErrorCode(undefined)
        setProfileView(res.view)
      }
    } catch {
      if (activeDirRef.current === requestedDir) {
        setErrorCode('PROBE_FAILED')
        setProfileView(undefined)
      }
    } finally {
      if (activeDirRef.current === requestedDir) {
        setLoading(false)
      }
    }
  }, [effectiveDirPath])

  useEffect(() => {
    loadProfileView()
  }, [loadProfileView])

  // 单源订阅主进程 directory-profile-updated（仅观测面）与 directory-context-updated（仅控制面）
  useEffect(() => {
    const api = window.electronAPI as any
    const cleanups: Array<() => void> = []

    if (api?.onDirectoryProfileUpdated && effectiveDirPath) {
      cleanups.push(
        api.onDirectoryProfileUpdated((payload: { directoryPath?: string }) => {
          const updatedDir = payload?.directoryPath
          if (!updatedDir) return
          if (
            isPathEqual(updatedDir, effectiveDirPath) ||
            isSubPath(effectiveDirPath, updatedDir) ||
            isSubPath(updatedDir, effectiveDirPath)
          ) {
            loadProfileView()
          }
        })
      )
    }

    if (api?.onDirectoryContextUpdated && effectiveDirPath) {
      cleanups.push(
        api.onDirectoryContextUpdated((payload: { directoryPath?: string }) => {
          const updatedDir = payload?.directoryPath
          if (!updatedDir) return
          if (
            isPathEqual(updatedDir, effectiveDirPath) ||
            isSubPath(updatedDir, effectiveDirPath)
          ) {
            onRefresh?.()
          }
        })
      )
    }

    return () => {
      for (const fn of cleanups) {
        try {
          fn()
        } catch {}
      }
    }
  }, [effectiveDirPath, loadProfileView, onRefresh])

  if (!effectiveDirPath) return null

  const isRootDirectory = Boolean(
    workspaceDirectoryPath && isPathEqual(effectiveDirPath, workspaceDirectoryPath)
  )

  const handleApplyImportedPack = async (selectedPack: DirectoryPolicyRulePack) => {
    const updates: {
      namingPattern?: string
      namingTemplate?: string
      analysisStrategy?: string
    } = {}
    if (selectedPack.namingPattern !== undefined) {
      updates.namingPattern = selectedPack.namingPattern
    }
    if (selectedPack.namingTemplate !== undefined) {
      updates.namingTemplate = selectedPack.namingTemplate
    }
    if (selectedPack.analysisStrategy !== undefined) {
      updates.analysisStrategy = selectedPack.analysisStrategy
    }
    await window.electronAPI?.updateDirectoryContextAnalysis?.(effectiveDirPath, updates)
    onRefresh?.()
  }

  return (
    <div data-testid="directory-profile-section" className="space-y-3">
      {/* 观测面：五态目录画像 + 确定性多语言综述 + 可点击受控标签胶囊 */}
      <DirectoryProfileOverviewCard
        dirPath={effectiveDirPath}
        loading={loading}
        view={profileView}
        errorCode={errorCode}
        isUnit={isUnit}
        isRegisteredInDb={Boolean(analysisResult)}
        getTagColor={getTagColor}
        onRetry={loadProfileView}
        onSelectTag={onSelectTag}
      />

      {/* 控制面：最小单元只读隔离，普通目录展示三合一规则编辑器 */}
      {!isUnit && (
        <DirectoryPolicyEditorSection
          dirPath={effectiveDirPath}
          contextAnalysis={analysisResult?.contextAnalysis ?? null}
          isRootDirectory={isRootDirectory}
          isLightweightModel={isLightweightModel}
          onSaved={onRefresh}
          onOpenImportModal={text => {
            setImportInitialText(text)
            setImportModalOpen(true)
          }}
        />
      )}

      {/* 三合一规则导入与预览弹窗（与通道来源完全解耦） */}
      <DirectoryPolicyImportModal
        open={importModalOpen}
        dirPath={effectiveDirPath}
        profileView={profileView}
        initialRawText={importInitialText}
        sampleFileNames={profileView?.sampledStems}
        onClose={() => {
          setImportModalOpen(false)
          setImportInitialText(undefined)
        }}
        onApply={handleApplyImportedPack}
      />
    </div>
  )
}
