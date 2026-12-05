/**
 * runtime-services 数据库服务导出
 */

export { DatabaseService, databaseService } from './database-service'
export {
  GENESIS_V1_SCHEMA,
  migrations,
  DatabaseNotReadyError,
  ERR_DATABASE_NOT_READY,
  ERR_DB_PROBE_FAILED,
  GENESIS_COMPLETE_KEY,
  probeDatabaseGenesisReadOnly,
  prepareRegionDatabaseBeforeOpen,
  quarantineDatabaseFiles,
  checkPeerRegionDataPresenceAsync
} from './database'

// 导出类型
export type { Database } from 'better-sqlite3'
