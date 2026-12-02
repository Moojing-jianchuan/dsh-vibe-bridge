# SQLite 设计（vibe-bridge）—— schema v2

> 目标：把「只追加 / 要按会话查 / 重启要补投」的数据从 JSON/JSONL 搬到 SQLite；
> **规则与开关仍是 JSON**（要能手改、要能 git diff、测试里有字节级断言）。
>
> v2 依据评审意见做了三处硬改动：时间戳统一 INTEGER、`pending_notices` 变成带状态机的可 claim 队列、
> `injections` 可收敛（分批清理 + checkpoint + 降采样）。

## 1. 位置与身份

```
<DSH_HOME>/vibe-bridge/vibe-bridge.db      ← 默认位置（配置 dbPath 可覆盖）
<DSH_HOME>/vibe-bridge/vibe-bridge.db-wal  ← WAL
<DSH_HOME>/vibe-bridge/vibe-bridge.db-shm
```

配置项：`dbPath`（默认空 = 上面的路径）、`dbEnabled`（默认 true）、
`dbFullAudit`（默认 **false**，见 §4 降采样）、`dbAuditSampleRate`（默认 **10**）。

```sql
PRAGMA application_id = 0x56425247;   -- "VBRG"
PRAGMA user_version   = 2;            -- schema 版本
PRAGMA journal_mode   = WAL;
PRAGMA synchronous    = NORMAL;
PRAGMA busy_timeout   = 2000;
```

打开自检顺序：`application_id` 非 0 且不等于本插件 → 拒开；为 0 但已有表 → 拒开；
`user_version > 2` → 拒开（不写新库）；`user_version = 1` → **迁移到 2**（见 §5）。

## 2. 表结构（v2）

> 所有时间列都是 **INTEGER epoch 毫秒**（不再用 ISO 字符串：排序与按时间清理不跨时区）。

```sql
CREATE TABLE IF NOT EXISTS injections (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  at           INTEGER NOT NULL,              -- epoch ms
  session_id   TEXT    NOT NULL,
  turn         INTEGER NOT NULL,
  step         INTEGER NOT NULL,
  before_count INTEGER NOT NULL,
  after_count  INTEGER NOT NULL,
  chars        INTEGER NOT NULL,
  rule_names   TEXT    NOT NULL,              -- JSON 数组
  kind         TEXT    NOT NULL,              -- 'rules' | 'step' | 'child-done'
  plugin_version TEXT  NOT NULL,
  rules_hash   TEXT,                          -- 规则内容 sha1（回溯“当时是哪套规则”）
  was_deduped  INTEGER NOT NULL DEFAULT 0,    -- 1 = 这一轮走了“同文不重发”的短句
  parent_id    TEXT,
  error        TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_injections_session_at ON injections(session_id, at);
CREATE INDEX IF NOT EXISTS idx_injections_at ON injections(at);

CREATE TABLE IF NOT EXISTS pending_notices (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id    TEXT    NOT NULL,
  child_id     TEXT    NOT NULL,
  child_turn   INTEGER NOT NULL DEFAULT -1,   -- -1 = 事件没带轮次；用 -1 而不是 NULL，UNIQUE 才生效
  label        TEXT,
  status       TEXT    NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','inflight','delivered','failed')),
  reason       TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  next_retry_at INTEGER,                      -- epoch ms，NULL = 立即可投
  source       TEXT,                          -- 'scan' | 'pre-step'
  delivered_via TEXT,
  created_at   INTEGER NOT NULL,
  delivered_at INTEGER,
  UNIQUE (parent_id, child_id, child_turn)    -- 同一子会话同一轮只入队一次
) STRICT;
CREATE INDEX IF NOT EXISTS idx_notices_claim ON pending_notices(parent_id, status, next_retry_at, id);

CREATE TABLE IF NOT EXISTS spawn_index (
  key        TEXT PRIMARY KEY,                -- sha256(work_dir|task_type|normalized_prompt)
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
) STRICT;
CREATE INDEX IF NOT EXISTS idx_spawn_seen ON spawn_index(last_seen);

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,                     -- schema_version / plugin_version /
  value TEXT NOT NULL                         -- last_checkpoint_at / last_purge_at / last_spawn_index_purge_at
) STRICT;
```

**不进库的东西**：`rules.json`、`nudges.json`（人手改、可 diff、验收有字节断言）。

## 3. 通知队列：入队 / claim / 退避

- 入队：`INSERT ... ON CONFLICT(parent_id, child_id, child_turn) DO NOTHING`（重复事件天然幂等）；
- 排水（单事务抢占，两个并发 drain 只有一个拿到同一条）：

```sql
BEGIN IMMEDIATE;
SELECT id FROM pending_notices
 WHERE parent_id = ? AND status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
 ORDER BY id LIMIT 1;
UPDATE pending_notices SET status = 'inflight', attempts = attempts + 1
 WHERE id = ? AND status = 'pending';   -- changes() = 1 才算抢到
COMMIT;
```

- 成功 → `delivered`（`delivered_at` + `delivered_via`）；
- 失败 → `pending` + `next_retry_at = now + 退避`（**1m / 5m / 15m**），第 5 次失败后转 `failed` 不再重试；
- 父会话 pre-step 排水时再按 `(child_id, child_turn)` 去重一次（双保险）。

## 4. 写入路径、降采样与降级

- 每次注入：默认**只写**「第 1 步（step=1）」、去重轮（`was_deduped=1`）、以及每 `dbAuditSampleRate` 次抽样的一条；
  `dbFullAudit: true` 时全写。采样落空的行**不写库也不写 JSONL**（否则降采样等于没做）。
- 任何 SQL 失败都**不抛**：库不可用/写失败 → 追加 `inject-debug.jsonl`，注入本身永远不受影响。
- 所有 SQL 用 `db.prepare` 预编译；单进程写 + WAL 足够，不引入连接池。

## 5. 迁移（v1 → v2）

`openStore` 检测到 `user_version = 1`（或旧表时间列仍是 TEXT）时，在**单事务**里：

1. 读旧表全部行（`injections` / `pending_notices` / `spawn_index`）；
2. `DROP` 旧表，按 v2 DDL 重建；
3. 逐行插入：ISO 时间 → `Date.parse()` 毫秒；v1 的 `status`（业务状态 done/failed）按 `delivered_at` 是否有值
   映射成状态机值（有 → `delivered`，无 → `pending`/`failed`）；
4. 重建索引，`PRAGMA user_version = 2`，写 `meta`；
5. 任一步失败 → `ROLLBACK`，旧库保持原样（**不静默丢数据**）。

## 6. 收敛与维护

- 启动时 + 每 24h 一次：`purgeInjections`（**先按时间删** >7 天，**再按会话兜底**每会话最多 2000 行）；
- 删除**分批**（每批 1000 行，批间 `await sleep(0)`），避免长事务锁库；
- 之后 `PRAGMA wal_checkpoint(PASSIVE)`，并写 `meta.last_checkpoint_at` / `last_purge_at`；
- `purgeSpawnIndex`：删掉 `last_seen` 超过 48h 且会话已结束的索引，写 `meta.last_spawn_index_purge_at`。

## 7. spawn 幂等

- key = `sha256(normcase(realpath(work_dir)) + '|' + task_type + '|' + normalize(prompt))`
  - Windows 路径 `realpath` 后 `toLowerCase()`；
  - prompt 归一化：trim、合并连续空白、剔除临时路径 / ISO 时间戳 / UUID / 长十六进制串；
  - **label 不参与**（同一任务换个名字不该新建会话）；跨父会话不复用（`parent_id` 必须一致）。
- 命中且子会话存活（`listChildren` / `agents.get` 状态）→ 直接返回原 id，结果标 `reused: true`，并 touch `last_seen`；
- TTL **48h，以 `last_seen` 为基准**；清理在启动时 + 每日一次。

## 8. 风险清单

1. `node:sqlite` 仍标 Experimental：所有调用包 try/catch，失败即降级 JSONL；
2. Windows 上 WAL 需要同目录可写；
3. 库被别的进程锁住：`busy_timeout=2000` + 失败降级；
4. 时间列改 INTEGER 后**不要**再往库里写 ISO 字符串（STRICT 会直接报错）。

## 9. 验收

- `meta.schema_version = 2`、`meta.plugin_version` 等于包版本；
- 造一个 v1 库 → 打开后自动迁到 v2，行数不变、时间列变 INTEGER；
- 同 `(parent, child, turn)` 重复入队只有一行；两个并发 drain 不会拿到同一条；
- 失败退避 1m/5m/15m，第 5 次后 `failed` 且不再重试；
- 2500+ 行按会话兜底删到 ≤2000，且批次数 > 1；
- `dbFullAudit:false` 时 10 次第 2 步只写约 1 条；`true` 时全写；
- 同 prompt 两次 spawn → 第二次 `reused: true`，且不再调用 `startActivation`。
