/**
 * SQLite 存储层（`node:sqlite`，无第三方依赖）。
 *
 * 设计见 `docs/sqlite-design.md`：
 * - 只存「只追加 / 要按会话查 / 重启要补投」的数据：注入审计、待投递通知、spawn 幂等索引；
 * - 规则与开关仍是 JSON（人手改、可 diff、测试有字节断言）；
 * - **任何失败都降级**：库打不开就追加 JSONL，绝不因为存储层坏掉而丢注入。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import * as path from 'node:path'

/** 本应用的库标识："VBRG"。防止误开别人的 SQLite 文件。 */
const APPLICATION_ID = 0x56425247
/** 当前 schema 版本；升版本时在 openStore 里逐版补齐。 */
const SCHEMA_VERSION = 1

/** `node:sqlite` 在 Node 24 仍是 experimental：拿不到就整体降级。 */
let DatabaseSync
try {
  ({ DatabaseSync } = await import('node:sqlite'))
} catch {
  DatabaseSync = undefined
}

/**
 * 打开/建库，并返回存储句柄。
 * @param dbPath - 数据库文件绝对路径。
 * @returns `{ enabled, db?, dbPath, reason? }`；`enabled=false` 表示已降级。
 */
export const openStore = (dbPath) => {
  if (DatabaseSync === undefined) return { enabled: false, dbPath, reason: 'node:sqlite 不可用' }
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
    db.exec(`
      CREATE TABLE IF NOT EXISTS injections (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        at           TEXT    NOT NULL,
        session_id   TEXT    NOT NULL,
        turn         INTEGER NOT NULL,
        step         INTEGER NOT NULL,
        before_count INTEGER NOT NULL,
        after_count  INTEGER NOT NULL,
        chars        INTEGER NOT NULL,
        rule_names   TEXT    NOT NULL,
        kind         TEXT    NOT NULL
      ) STRICT
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_injections_session_at ON injections(session_id, at)')
    db.exec(`
      CREATE TABLE IF NOT EXISTS pending_notices (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_id    TEXT    NOT NULL,
        child_id     TEXT    NOT NULL,
        label        TEXT,
        status       TEXT    NOT NULL,
        reason       TEXT,
        child_turn   INTEGER,
        created_at   TEXT    NOT NULL,
        delivered_at TEXT
      ) STRICT
    `)
    db.exec('CREATE INDEX IF NOT EXISTS idx_notices_pending ON pending_notices(parent_id, delivered_at)')
    db.exec(`
      CREATE TABLE IF NOT EXISTS spawn_index (
        key        TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen  TEXT NOT NULL
      ) STRICT
    `)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    return { enabled: true, db, dbPath }
  } catch (error) {
    try {
      db?.close()
    } catch {
      /* 关不掉也无所谓 */
    }
    return { enabled: false, dbPath, reason: String(error?.message ?? error) }
  }
}

/**
 * 记录一次注入；库不可用或写失败时退回 JSONL。
 * @param store - `openStore()` 的返回值。
 * @param record - `{ sessionId, turn, step, before, after, chars, rules, kind? }`。
 * @param jsonlPath - 降级追加的 JSONL 路径。
 */
export const recordInjection = (store, record, jsonlPath) => {
  const payload = {
    at: new Date().toISOString(),
    session_id: record.sessionId,
    turn: Number(record.turn ?? 0),
    step: Number(record.step ?? 1),
    before_count: Number(record.before ?? 0),
    after_count: Number(record.after ?? 0),
    chars: Number(record.chars ?? 0),
    rule_names: JSON.stringify(record.rules ?? []),
    kind: record.kind ?? (Number(record.step ?? 1) === 1 ? 'rules' : 'step'),
  }
  if (store.enabled) {
    try {
      store.db
        .prepare(
          `INSERT INTO injections (at, session_id, turn, step, before_count, after_count, chars, rule_names, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        )
      return
    } catch {
      /* 落到 JSONL */
    }
  }
  try {
    appendFileSync(jsonlPath, `${JSON.stringify(payload)}\n`, 'utf8')
  } catch {
    /* 诊断数据，丢了不影响注入 */
  }
}

/**
 * 入队一条待投递通知。
 * @returns 是否写进了库（false 时调用方仍有内存队列兜底）。
 */
export const enqueueNotice = (store, notice) => {
  if (!store.enabled) return false
  try {
    store.db
      .prepare(
        `INSERT INTO pending_notices (parent_id, child_id, label, status, reason, child_turn, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        notice.parentId,
        notice.childId,
        notice.label ?? '',
        notice.status ?? 'done',
        notice.reason ?? 'spawn',
        notice.turn === undefined ? null : Number(notice.turn),
        new Date().toISOString(),
      )
    return true
  } catch {
    return false
  }
}

/**
 * 取出某会话未投递的通知并标记已投递（重启后仍能补投）。
 * @returns 通知数组（按入队顺序）。
 */
export const drainNotices = (store, parentId) => {
  if (!store.enabled) return []
  try {
    const rows = store.db
      .prepare(
        `SELECT id, child_id, label, status, reason, child_turn FROM pending_notices
         WHERE parent_id = ? AND delivered_at IS NULL ORDER BY id`,
      )
      .all(parentId)
    if (rows.length === 0) return []
    const mark = store.db.prepare('UPDATE pending_notices SET delivered_at = ? WHERE id = ?')
    const at = new Date().toISOString()
    for (const row of rows) mark.run(at, row.id)
    return rows.map((row) => ({
      childId: row.child_id,
      label: row.label ?? '',
      status: row.status,
      reason: row.reason ?? 'spawn',
      turn: row.child_turn ?? undefined,
    }))
  } catch {
    return []
  }
}

/**
 * 首次接管时把旧的 `inject-debug.jsonl` 导入并改名留证（不删数据）。
 * @returns 导入行数。
 */
export const importLegacyJsonl = (store, jsonlPath) => {
  if (!store.enabled || !existsSync(jsonlPath)) return 0
  try {
    if (statSync(jsonlPath).size === 0) return 0
    const lines = readFileSync(jsonlPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
    const insert = store.db.prepare(
      `INSERT INTO injections (at, session_id, turn, step, before_count, after_count, chars, rule_names, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    let imported = 0
    for (const line of lines) {
      try {
        const row = JSON.parse(line)
        insert.run(
          String(row.at ?? new Date().toISOString()),
          String(row.sessionId ?? row.session_id ?? ''),
          Number(row.turn ?? 0),
          Number(row.step ?? 1),
          Number(row.before ?? 0),
          Number(row.after ?? 0),
          Number(row.chars ?? 0),
          JSON.stringify(row.rules ?? []),
          Number(row.step ?? 1) === 1 ? 'rules' : 'step',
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
