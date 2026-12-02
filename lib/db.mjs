/**
 * SQLite 存储层（`node:sqlite`，无第三方依赖）—— **schema v2**。
 *
 * 设计见 `docs/sqlite-design.md`：
 * - 只存「只追加 / 要按会话查 / 重启要补投」的数据：注入审计、待投递通知、spawn 幂等索引；
 * - 规则与开关仍是 JSON（人手改、可 diff、测试有字节断言）；
 * - **任何失败都降级**：库打不开就追加 JSONL，绝不因为存储层坏掉而丢注入。
 *
 * v2 相对 v1 的三处硬改动（评审意见）：
 * 1. 所有时间列改成 **INTEGER epoch ms**（排序/清理不跨时区）；
 * 2. `pending_notices` 加唯一约束 + 状态机 + claim 抢占 + 指数退避；
 * 3. `injections` 可收敛：先按时间删、再按会话兜底删，分批执行 + WAL checkpoint + 降采样。
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs'
import * as path from 'node:path'

/** 本应用的库标识："VBRG"。防止误开别人的 SQLite 文件。 */
const APPLICATION_ID = 0x56425247
/** 当前 schema 版本；升版本时在 openStore 里逐版补齐。 */
export const SCHEMA_VERSION = 2

/** `node:sqlite` 在 Node 24 仍是 experimental：拿不到就整体降级。 */
let DatabaseSync
try {
  ({ DatabaseSync } = await import('node:sqlite'))
} catch {
  DatabaseSync = undefined
}

/** 通知状态机允许的取值。 */
const NOTICE_STATUSES = ['pending', 'inflight', 'delivered', 'failed']
/** 退避阶梯：1m / 5m / 15m，之后不再重试（最多 5 次）。 */
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 900_000]
/** 最多尝试次数。 */
const MAX_ATTEMPTS = 5
/** 降采样计数器（进程内累计；跨调用共享，否则每次从 0 开始永远采不到）。 */
let auditCounter = 0

/** 毫秒时间戳归一化：数字直接用；ISO 字符串解析；解析不了用 now。 */
const toMs = (value, fallback = Date.now()) => {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^\d+$/.test(trimmed)) return Number(trimmed)
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

/** v2 的三张主表 DDL（也用于迁移时建临时表）。 */
const DDL = {
  injections: `CREATE TABLE IF NOT EXISTS injections (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,
  session_id   TEXT    NOT NULL,
  turn         INTEGER NOT NULL,
  step         INTEGER NOT NULL,
  before_count INTEGER NOT NULL,
  after_count  INTEGER NOT NULL,
  chars        INTEGER NOT NULL,
  rule_names   TEXT    NOT NULL,
  kind         TEXT    NOT NULL,
  plugin_version TEXT  NOT NULL,
  rules_hash   TEXT,
  was_deduped  INTEGER NOT NULL DEFAULT 0,
  parent_id    TEXT,
  error        TEXT
) STRICT`,
  pending_notices: `CREATE TABLE IF NOT EXISTS pending_notices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id    TEXT    NOT NULL,
  child_id     TEXT    NOT NULL,
  child_turn   INTEGER NOT NULL DEFAULT -1,
  label        TEXT,
  status       TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','inflight','delivered','failed')),
  reason       TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  next_retry_at INTEGER,
  source       TEXT,
  delivered_via TEXT,
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE (parent_id, child_id, child_turn)
) STRICT`,
  spawn_index: `CREATE TABLE IF NOT EXISTS spawn_index (
  key        TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  parent_id  TEXT,
  title      TEXT,
  work_dir   TEXT,
  status     TEXT,
  last_turn  INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  ended_at   INTEGER
) STRICT`,
  meta: `CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT`,
}

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_injections_session_at ON injections(session_id, at)',
  'CREATE INDEX IF NOT EXISTS idx_injections_at ON injections(at)',
  'CREATE INDEX IF NOT EXISTS idx_notices_claim ON pending_notices(parent_id, status, next_retry_at, id)',
  'CREATE INDEX IF NOT EXISTS idx_notices_dup ON pending_notices(parent_id, child_id, child_turn)',
  'CREATE INDEX IF NOT EXISTS idx_spawn_seen ON spawn_index(last_seen)',
]

/** 表里某列的类型（不存在返回 undefined）——用来判定 v1（TEXT 时间戳）。 */
const columnType = (db, table, column) => {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all()
    const hit = cols.find((entry) => entry.name === column)
    return hit === undefined ? undefined : String(hit.type ?? '').toUpperCase()
  } catch {
    return undefined
  }
}

const hasTable = (db, table) =>
  db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined

/**
 * v1 → v2 迁移：读旧行、插新表、删旧表。任一步失败整事务回滚（旧数据保持原样）。
 * @param db - 已打开的 DatabaseSync。
 * @param pluginVersion - 写入 meta 的版本号。
 * @returns 迁移摘要 `{ injections, notices, spawns }`。
 */
const migrateV1ToV2 = (db, pluginVersion) => {
  const summary = { injections: 0, notices: 0, spawns: 0 }
  const injectedText = columnType(db, 'injections', 'at') === 'TEXT'
  const noticeText = columnType(db, 'pending_notices', 'created_at') === 'TEXT'
  const spawnText = columnType(db, 'spawn_index', 'created_at') === 'TEXT'
  if (!injectedText && !noticeText && !spawnText) return summary

  db.exec('BEGIN IMMEDIATE')
  try {
    if (injectedText) {
      const rows = db.prepare('SELECT * FROM injections').all()
      db.exec('DROP TABLE injections')
      db.exec(DDL.injections.replace('CREATE TABLE IF NOT EXISTS injections', 'CREATE TABLE injections'))
      const insert = db.prepare(
        `INSERT INTO injections (id, at, session_id, turn, step, before_count, after_count, chars, rule_names, kind,
                                 plugin_version, rules_hash, was_deduped, parent_id, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL)`,
      )
      for (const row of rows) {
        insert.run(
          row.id,
          toMs(row.at),
          String(row.session_id ?? ''),
          Number(row.turn ?? 0),
          Number(row.step ?? 1),
          Number(row.before_count ?? 0),
          Number(row.after_count ?? 0),
          Number(row.chars ?? 0),
          String(row.rule_names ?? '[]'),
          String(row.kind ?? 'rules'),
          String(pluginVersion ?? 'unknown'),
        )
        summary.injections += 1
      }
    }
    if (noticeText) {
      const rows = db.prepare('SELECT * FROM pending_notices').all()
      db.exec('DROP TABLE pending_notices')
      db.exec(DDL.pending_notices.replace('CREATE TABLE IF NOT EXISTS pending_notices', 'CREATE TABLE pending_notices'))
      const insert = db.prepare(
        `INSERT INTO pending_notices (id, parent_id, child_id, child_turn, label, status, reason, attempts,
                                     last_error, next_retry_at, source, delivered_via, created_at, delivered_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, 'scan', ?, ?, ?)`,
      )
      for (const row of rows) {
        // v1 的 status 是业务状态（done/failed），v2 是状态机：已投递 → delivered，其余 → pending。
        const deliveredAt = row.delivered_at === null || row.delivered_at === undefined ? null : toMs(row.delivered_at)
        const status = deliveredAt !== null ? 'delivered' : row.status === 'failed' ? 'failed' : 'pending'
        insert.run(
          row.id,
          String(row.parent_id ?? ''),
          String(row.child_id ?? ''),
          row.child_turn === null || row.child_turn === undefined ? -1 : Number(row.child_turn),
          row.label ?? '',
          status,
          row.reason ?? 'spawn',
          deliveredAt !== null ? 'legacy' : null,
          toMs(row.created_at),
          deliveredAt,
        )
        summary.notices += 1
      }
    }
    if (spawnText) {
      const rows = db.prepare('SELECT * FROM spawn_index').all()
      db.exec('DROP TABLE spawn_index')
      db.exec(DDL.spawn_index.replace('CREATE TABLE IF NOT EXISTS spawn_index', 'CREATE TABLE spawn_index'))
      const insert = db.prepare(
        `INSERT INTO spawn_index (key, session_id, parent_id, title, work_dir, status, last_turn, created_by, created_at, last_seen, ended_at)
         VALUES (?, ?, NULL, NULL, NULL, 'running', 0, NULL, ?, ?, NULL)`,
      )
      for (const row of rows) {
        insert.run(String(row.key), String(row.session_id), toMs(row.created_at), toMs(row.last_seen))
        summary.spawns += 1
      }
    }
    db.exec('COMMIT')
    return summary
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败也把原错误抛出去 */
    }
    throw error
  }
}

/**
 * 打开/建库，并按版本迁移到 v2。
 * @param dbPath - 数据库文件绝对路径。
 * @param options - `{ pluginVersion?: string }`。
 * @returns `{ enabled, db?, dbPath, reason?, migrated? }`；`enabled=false` 表示已降级。
 */
export const openStore = (dbPath, options = {}) => {
  if (DatabaseSync === undefined) return { enabled: false, dbPath, reason: 'node:sqlite 不可用' }
  const pluginVersion = String(options.pluginVersion ?? 'unknown')
  let db
  try {
    mkdirSync(path.dirname(dbPath), { recursive: true })
    db = new DatabaseSync(dbPath)
    const { application_id: applicationId } = db.prepare('PRAGMA application_id').get()
    const { user_version: version } = db.prepare('PRAGMA user_version').get()
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
      .all()
      .map((row) => row.name)
    if (applicationId !== 0 && applicationId !== APPLICATION_ID) {
      throw new Error(`不是本插件的数据库（application_id=${applicationId}）`)
    }
    if (applicationId === 0 && tables.length > 0) {
      throw new Error('目标文件已有别的表，且不是本插件的库')
    }
    if (version > SCHEMA_VERSION) {
      throw new Error(`库的 schema 版本 ${version} 高于代码支持的 ${SCHEMA_VERSION}，拒绝写入`)
    }
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    db.exec('PRAGMA busy_timeout = 2000')
    db.exec(`PRAGMA application_id = ${APPLICATION_ID}`)

    // v1 → v2：先搬数据（事务内），再走统一的建表/索引。
    const migrated = version === 1 ? migrateV1ToV2(db, pluginVersion) : { injections: 0, notices: 0, spawns: 0 }

    for (const ddl of Object.values(DDL)) db.exec(ddl)
    for (const index of INDEXES) db.exec(index)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    setMeta.run('schema_version', String(SCHEMA_VERSION))
    setMeta.run('plugin_version', pluginVersion)
    return { enabled: true, db, dbPath, migrated }
  } catch (error) {
    try {
      db?.close()
    } catch {
      /* 关不掉也无所谓 */
    }
    return { enabled: false, dbPath, reason: String(error?.message ?? error) }
  }
}

/** 读一条 meta。 */
export const readMeta = (store, key) => {
  if (!store?.enabled) return undefined
  try {
    const row = store.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row?.value
  } catch {
    return undefined
  }
}

/** 写一条 meta（失败静默：诊断数据）。 */
export const writeMeta = (store, key, value) => {
  if (!store?.enabled) return false
  try {
    store.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value))
    return true
  } catch {
    return false
  }
}

/**
 * 记录一次注入；库不可用或写失败时退回 JSONL。
 *
 * 降采样（正式运行默认开）：`step === 1`（第 1 步）、去重轮（`wasDeduped`）、以及每 `sampleRate` 次抽样各写一条；
 * `fullAudit: true` 时全写。
 * @param store - `openStore()` 的返回值。
 * @param record - 本轮注入信息。
 * @param jsonlPath - 降级追加的 JSONL 路径。
 * @param audit - `{ fullAudit?: boolean, sampleRate?: number }`。
 * @returns 是否写进了库。
 */
export const recordInjection = (store, record, jsonlPath, audit = {}) => {
  const now = Date.now()
  const payload = {
    at: now,
    session_id: record.sessionId,
    turn: Number(record.turn ?? 0),
    step: Number(record.step ?? 1),
    before_count: Number(record.before ?? 0),
    after_count: Number(record.after ?? 0),
    chars: Number(record.chars ?? 0),
    rule_names: JSON.stringify(record.rules ?? []),
    kind: record.kind ?? (Number(record.step ?? 1) === 1 ? 'rules' : 'step'),
    plugin_version: String(record.pluginVersion ?? 'unknown'),
    rules_hash: record.rulesHash ?? null,
    was_deduped: record.wasDeduped === true ? 1 : 0,
    parent_id: record.parentId ?? null,
    error: record.error ?? null,
  }
  const fullAudit = audit.fullAudit === true
  const sampleRate = Number.isFinite(Number(audit.sampleRate)) && Number(audit.sampleRate) >= 1 ? Number(audit.sampleRate) : 10
  const shouldWrite = () => {
    if (fullAudit) return true
    // 第 1 步 / 去重轮一定写：这两类最能解释“为什么这轮长这样”。
    if (payload.step === 1) return true
    if (payload.was_deduped === 1) return true
    auditCounter += 1
    return auditCounter % sampleRate === 0
  }
  // 采样落空 = 这条审计不写（也不要污染 JSONL，否则降采样等于没做）。
  if (!shouldWrite()) return false
  if (store?.enabled) {
    try {
      store.db
        .prepare(
          `INSERT INTO injections (at, session_id, turn, step, before_count, after_count, chars, rule_names, kind,
                                   plugin_version, rules_hash, was_deduped, parent_id, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          payload.at,
          payload.session_id,
          payload.turn,
          payload.step,
          payload.before_count,
          payload.after_count,
          payload.chars,
          payload.rule_names,
          payload.kind,
          payload.plugin_version,
          payload.rules_hash,
          payload.was_deduped,
          payload.parent_id,
          payload.error,
        )
      return true
    } catch {
      /* 落到 JSONL */
    }
  }
  try {
    appendFileSync(jsonlPath, `${JSON.stringify(payload)}\n`, 'utf8')
  } catch {
    /* 诊断数据，丢了不影响注入 */
  }
  return false
}

/**
 * 入队一条待投递通知（同一 `(parent, child, turn)` 只留一行）。
 * @returns 是否真的插入了（重复入队返回 false；调用方仍有内存队列兜底）。
 */
export const enqueueNotice = (store, notice) => {
  if (!store?.enabled) return false
  try {
    const result = store.db
      .prepare(
        `INSERT INTO pending_notices (parent_id, child_id, child_turn, label, status, reason, attempts, source, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, 0, ?, ?)
         ON CONFLICT(parent_id, child_id, child_turn) DO NOTHING`,
      )
      .run(
        String(notice.parentId ?? ''),
        String(notice.childId ?? ''),
        notice.turn === undefined || notice.turn === null ? -1 : Number(notice.turn),
        notice.label ?? '',
        notice.reason ?? 'spawn',
        notice.source ?? 'pre-step',
        Date.now(),
      )
    return Number(result.changes) > 0
  } catch {
    return false
  }
}

/**
 * claim 抢占一条可投递通知（单事务）：`pending → inflight`，`attempts+1`。
 * 并发两个 drain 只有一个能拿到同一条。
 * @returns 通知行（含 id/label/status/attempts）或 undefined。
 */
export const claimNotice = (store, parentId, now = Date.now()) => {
  if (!store?.enabled) return undefined
  const db = store.db
  db.exec('BEGIN IMMEDIATE')
  try {
    const candidate = db
      .prepare(
        `SELECT id FROM pending_notices
          WHERE parent_id = ? AND status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
          ORDER BY id LIMIT 1`,
      )
      .get(String(parentId), Number(now))
    if (candidate === undefined) {
      db.exec('COMMIT')
      return undefined
    }
    const updated = db
      .prepare("UPDATE pending_notices SET status = 'inflight', attempts = attempts + 1 WHERE id = ? AND status = 'pending'")
      .run(candidate.id)
    if (Number(updated.changes) !== 1) {
      db.exec('COMMIT')
      return undefined
    }
    const row = db.prepare('SELECT * FROM pending_notices WHERE id = ?').get(candidate.id)
    db.exec('COMMIT')
    return row
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* 回滚失败就把原错误抛给调用方（调用方会降级） */
    }
    throw error
  }
}

/** 标记投递成功。 */
export const markNoticeDelivered = (store, id, deliveredVia = 'pre-step') => {
  if (!store?.enabled) return false
  try {
    store.db
      .prepare("UPDATE pending_notices SET status = 'delivered', delivered_at = ?, delivered_via = ?, last_error = NULL WHERE id = ?")
      .run(Date.now(), deliveredVia, Number(id))
    return true
  } catch {
    return false
  }
}

/** 标记投递失败并安排退避（超过上限则永久 failed）。 */
export const markNoticeFailed = (store, id, error, attempts = 0) => {
  if (!store?.enabled) return false
  const nextAttempt = Number(attempts) + 0
  const delay = RETRY_DELAYS_MS[Math.min(Math.max(nextAttempt - 1, 0), RETRY_DELAYS_MS.length - 1)]
  const giveUp = nextAttempt >= MAX_ATTEMPTS
  try {
    store.db
      .prepare("UPDATE pending_notices SET status = ?, last_error = ?, next_retry_at = ? WHERE id = ?")
      .run(giveUp ? 'failed' : 'pending', String(error ?? 'unknown'), giveUp ? null : Date.now() + delay, Number(id))
    return true
  } catch {
    return false
  }
}

/**
 * 排水：claim 一条 → 返回给调用方投递；调用方成功后调 `markNoticeDelivered`。
 *
 * 保留 v1 的「取出即标记已投递」语义：本函数在返回前就把这批标成 delivered
 * （注入是紧接着同步发生的，失败会走 catch 分支标 failed + 退避）。
 * @returns 通知数组（已按 `(childId, turn)` 去重）。
 */
export const drainNotices = (store, parentId, options = {}) => {
  const limit = Number.isFinite(Number(options.limit)) ? Number(options.limit) : 20
  const claimed = []
  try {
    for (let index = 0; index < limit; index += 1) {
      const row = claimNotice(store, parentId, options.now ?? Date.now())
      if (row === undefined) break
      claimed.push(row)
    }
  } catch {
    return []
  }
  const seen = new Set()
  const notices = []
  for (const row of claimed) {
    const key = `${row.child_id}#${row.child_turn}`
    if (seen.has(key)) {
      markNoticeDelivered(store, row.id, 'dedupe')
      continue
    }
    seen.add(key)
    markNoticeDelivered(store, row.id, 'pre-step')
    notices.push({
      childId: row.child_id,
      label: row.label ?? '',
      status: row.reason ?? 'done',
      reason: row.reason ?? 'spawn',
      turn: row.child_turn === -1 ? undefined : row.child_turn,
    })
  }
  return notices
}

/** 分批删除（每批 `batchSize` 行，批间让出事件循环），避免长事务锁库。 */
const deleteInBatches = async (store, selectSql, params, batchSize, sleep) => {
  const db = store.db
  let deleted = 0
  let batches = 0
  for (;;) {
    const rows = db.prepare(selectSql).all(...params, batchSize)
    if (rows.length === 0) break
    const ids = rows.map((row) => row.id)
    const placeholders = ids.map(() => '?').join(',')
    const result = db.prepare(`DELETE FROM injections WHERE id IN (${placeholders})`).run(...ids)
    deleted += Number(result.changes ?? 0)
    batches += 1
    if (batches > 10_000) break
    await sleep()
  }
  return { deleted, batches }
}

/**
 * 收敛 `injections`：先按时间删（> maxAgeDays），再按会话兜底删（每会话最多 perSessionCap 行），都分批。
 * @param store - 存储句柄。
 * @param options - `{ now?, maxAgeDays?, perSessionCap?, batchSize?, sleep? }`。
 * @returns `{ byAge, byCap, batches }`。
 */
export const purgeInjections = async (store, options = {}) => {
  const empty = { byAge: 0, byCap: 0, batches: 0 }
  if (!store?.enabled) return empty
  const now = Number(options.now ?? Date.now())
  const maxAgeDays = Number(options.maxAgeDays ?? 7)
  const perSessionCap = Number(options.perSessionCap ?? 2000)
  const batchSize = Number(options.batchSize ?? 1000)
  const sleep = options.sleep ?? (() => new Promise((resolve) => setTimeout(resolve, 0)))
  try {
    const cutoff = now - maxAgeDays * 24 * 60 * 60 * 1000
    const byAge = await deleteInBatches(store, 'SELECT id FROM injections WHERE at < ? ORDER BY id LIMIT ?', [cutoff], batchSize, sleep)
    let byCap = 0
    let capBatches = 0
    const sessions = store.db.prepare('SELECT DISTINCT session_id FROM injections').all()
    for (const row of sessions) {
      // 自包含条件：保留每个会话最新的 N 行，其余删掉。
      // 不用“锚点行 + id 比较”，因为锚点行本身也可能被删，后续批次就查不到边界了。
      const older = await deleteInBatches(
        store,
        'SELECT id FROM injections WHERE session_id = ? AND id NOT IN (SELECT id FROM injections WHERE session_id = ? ORDER BY at DESC, id DESC LIMIT ?) LIMIT ?',
        [row.session_id, row.session_id, perSessionCap],
        batchSize,
        sleep,
      )
      byCap += older.deleted
      capBatches += older.batches
    }
    writeMeta(store, 'last_purge_at', String(now))
    return { byAge: byAge.deleted, byCap, batches: byAge.batches + capBatches }
  } catch {
    return empty
  }
}

/** 定期 WAL checkpoint（PASSIVE：不阻塞读）。 */
export const checkpoint = (store) => {
  if (!store?.enabled) return false
  try {
    store.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    writeMeta(store, 'last_checkpoint_at', String(Date.now()))
    return true
  } catch {
    return false
  }
}

/** 归一化 prompt：trim、合并空白、剔除易变内容（临时路径/时间戳/随机 id）。 */
export const normalizePrompt = (prompt) => {
  return String(prompt ?? '')
    .replace(/[A-Za-z]:\\[^\s"']*\\Temp\\[^\s"']*/gi, '<tmp>')
    .replace(/(?:^|\s)\/tmp\/[^\s"']*/g, ' <tmp>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<id>')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 归一化工作目录：realpath（失败退回 resolve），Windows 再 toLowerCase。 */
export const normalizeWorkDir = (workDir) => {
  const raw = String(workDir ?? '')
  if (raw.length === 0) return ''
  let resolved = raw
  try {
    resolved = realpathSync.native(raw)
  } catch {
    resolved = path.resolve(raw)
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * spawn 幂等 key：`sha256(normcase(realpath(work_dir)) | task_type | normalize(prompt))`。
 * **label 不参与**（同一任务换个名字不该新建会话）。
 */
export const spawnIndexKey = ({ workDir, taskType, prompt }) => {
  const material = `${normalizeWorkDir(workDir)}|${String(taskType ?? 'general')}|${normalizePrompt(prompt)}`
  return createHash('sha256').update(material, 'utf8').digest('hex')
}

/**
 * 查幂等索引：命中且子会话仍存活（TTL 以 `last_seen` 为基准）→ 返回原 id 并 touch。
 * @param store - 存储句柄。
 * @param key - `spawnIndexKey()` 的结果。
 * @param options - `{ now?, ttlMs?, isAlive? }`（`isAlive` 同步谓词）。
 * @returns `{ sessionId }` 或 undefined。
 */
export const lookupSpawn = (store, key, options = {}) => {
  if (!store?.enabled) return undefined
  const now = Number(options.now ?? Date.now())
  const ttlMs = Number(options.ttlMs ?? 48 * 60 * 60 * 1000)
  const isAlive = options.isAlive ?? (() => true)
  try {
    const row = store.db.prepare('SELECT session_id, last_seen, status, parent_id FROM spawn_index WHERE key = ?').get(String(key))
    if (row === undefined) return undefined
    if (Number(row.last_seen) < now - ttlMs) return undefined
    // 跨父会话不复用：同一个 key 属于别的父会话时视为未命中（子会话的归属不能串）。
    if (typeof options.parentId === 'string' && options.parentId.length > 0 && typeof row.parent_id === 'string' && row.parent_id.length > 0 && row.parent_id !== options.parentId) {
      return undefined
    }
    if (isAlive(row.session_id) !== true) return undefined
    store.db.prepare('UPDATE spawn_index SET last_seen = ? WHERE key = ?').run(now, String(key))
    return { sessionId: row.session_id }
  } catch {
    return undefined
  }
}

/** 记一条 spawn 索引（幂等：同 key 覆盖）。 */
export const recordSpawn = (store, entry) => {
  if (!store?.enabled) return false
  const now = Number(entry.now ?? Date.now())
  try {
    store.db
      .prepare(
        `INSERT INTO spawn_index (key, session_id, parent_id, title, work_dir, status, last_turn, created_by, created_at, last_seen, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(key) DO UPDATE SET
           session_id = excluded.session_id,
           parent_id = excluded.parent_id,
           title = excluded.title,
           work_dir = excluded.work_dir,
           status = excluded.status,
           last_seen = excluded.last_seen`,
      )
      .run(
        String(entry.key),
        String(entry.sessionId),
        entry.parentId ?? null,
        entry.title ?? null,
        entry.workDir ?? null,
        entry.status ?? 'running',
        Number(entry.lastTurn ?? 0),
        entry.createdBy ?? null,
        now,
        now,
      )
    return true
  } catch {
    return false
  }
}

/** 清理过期的 spawn 索引（`last_seen` 早于 TTL 且会话已结束）。 */
export const purgeSpawnIndex = (store, options = {}) => {
  if (!store?.enabled) return 0
  const now = Number(options.now ?? Date.now())
  const ttlMs = Number(options.ttlMs ?? 48 * 60 * 60 * 1000)
  const isAlive = options.isAlive ?? (() => false)
  try {
    const rows = store.db.prepare('SELECT key, session_id, last_seen FROM spawn_index WHERE last_seen < ?').all(now - ttlMs)
    let removed = 0
    const del = store.db.prepare('DELETE FROM spawn_index WHERE key = ?')
    for (const row of rows) {
      if (isAlive(row.session_id) === true) continue
      removed += Number(del.run(row.key).changes ?? 0)
    }
    writeMeta(store, 'last_spawn_index_purge_at', String(now))
    return removed
  } catch {
    return 0
  }
}

/**
 * 首次接管时把旧的 `inject-debug.jsonl` 导入并改名留证（不删数据）。
 * @returns 导入行数。
 */
export const importLegacyJsonl = (store, jsonlPath, options = {}) => {
  if (!store?.enabled || !existsSync(jsonlPath)) return 0
  try {
    if (statSync(jsonlPath).size === 0) return 0
    const lines = readFileSync(jsonlPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
    const insert = store.db.prepare(
      `INSERT INTO injections (at, session_id, turn, step, before_count, after_count, chars, rule_names, kind,
                               plugin_version, rules_hash, was_deduped, parent_id, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL)`,
    )
    const pluginVersion = String(options.pluginVersion ?? 'unknown')
    let imported = 0
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        insert.run(
          toMs(row.at),
          String(row.sessionId ?? row.session_id ?? ''),
          Number(row.turn ?? 0),
          Number(row.step ?? 1),
          Number(row.before ?? 0),
          Number(row.after ?? 0),
          Number(row.chars ?? 0),
          JSON.stringify(row.rules ?? []),
          Number(row.step ?? 1) === 1 ? 'rules' : 'step',
          pluginVersion,
        )
        imported += 1
      } catch {
        /* 跳过坏行 */
      }
    }
    renameSync(jsonlPath, `${jsonlPath}.imported`)
    return imported
  } catch {
    return 0
  }
}

/** 仅供测试：导出内部常量。 */
export const __internals = { NOTICE_STATUSES, RETRY_DELAYS_MS, MAX_ATTEMPTS, toMs }
