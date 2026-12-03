import React from 'react'
import { FlyfishPreview as Viewer } from '../common/FlyfishPreview'
import { useTheme } from '../ui/theme-provider'

interface FlyfishPreviewProps {
  filePath: string
  fileName: string
  extension?: string
  isPrivate?: boolean
}

export const FlyfishPreview: React.FC<FlyfishPreviewProps> = ({
  filePath,
  fileName,
  extension,
  isPrivate
}) => {
  const { theme } = useTheme()
  return (
    <Viewer
      filePath={filePath}
      fileName={fileName}
      extension={extension}
      theme={theme === 'auto' ? 'system' : theme}
      isPrivate={isPrivate}
    />
  )
}
