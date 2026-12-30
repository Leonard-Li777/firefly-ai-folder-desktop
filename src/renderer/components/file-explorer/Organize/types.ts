import type { VirtualDirectoryNode } from '@firefly/types'

export type {
  Stage,
  OrganizeMode,
  OrganizeOptions,
  ProgressInfo
} from '../../../stores/organize-store'

export interface IncrementalVirtualDirectoryNode extends VirtualDirectoryNode {
  subdirectories: IncrementalVirtualDirectoryNode[]
  /** 增量视图隐藏前批次文件时，该目录原本直属的全部文件数（含历史） */
  directFileCount?: number
  /** 增量视图隐藏前批次文件时，该目录及子孙目录本批新增文件数 */
  batchNewCount?: number
}
