# SQLite 设计（vibe-bridge）

> 目标：把「只追加 / 要按会话查 / 重启要补投」的数据从 JSON/JSONL 搬到 SQLite；
> **规则与开关仍是 JSON**（要能手改、要能 git diff、测试里有字节级断言）。

## 1. 位置与身份

```
D:\ds_work\vibe-bridge\vibe-bridge.db        ← 主库（用户指定目录）
D:\ds_work\vibe-bridge\vibe-bridge.db-wal    ← WAL
D:\ds_work\vibe-bridge\vibe-bridge.db-shm
```

配置项 `dbPath`（默认上面这个路径），`dbEnabled`（默认 true；关掉则退回 JSONL/JSON）。

身份与版本沿用宿主 `dsh-session-query-sqlite` 的做法：

```sql
PRAGMA application_id = 0x56425247;   -- "VBRG"，防止误开别人的库
PRAGMA user_version   = 1;            -- schema 版本，降级/未知版本时整库重建（本库是派生数据）
PRAGMA journal_mode   = WAL;          -- 并发读 + 崩溃安全
PRAGMA synchronous    = NORMAL;
PRAGMA busy_timeout   = 2000;
```

打开时的自检顺序（照抄宿主，含拒开逻辑）：

1. 文件不存在 → 建目录 + 建库；
2. `application_id` 非 0 且不等于 `0x56425247` → **报错拒开**（不是我们的库）；
3. `application_id` 为 0 但已有用户表 → 报错（既不是空库也不是我们的库）；
4. `user_version` 未知（> 当前）→ 拒绝（避免旧代码写坏新库）；`< 当前` → 逐版本执行迁移。

## 2. 表设计（schema v1）

```sql
-- 注入审计：每次真正注入一条（替代 inject-debug.jsonl）
CREATE TABLE IF NOT EXISTS injections (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT    NOT NULL,          -- ISO8601
  session_id  TEXT    NOT NULL,
  turn        INTEGER NOT NULL,
  step        INTEGER NOT NULL,
  before_count INTEGER NOT NULL,         -- 注入前 decision.messages 条数
  after_count  INTEGER NOT NULL,         -- 注入后
  chars       INTEGER NOT NULL,
  rule_names  TEXT    NOT NULL,          -- JSON 数组，如 ["nudge"] / ["nudge-step"]
  kind        TEXT    NOT NULL           -- 'rules' | 'step' | 'child-done'
) STRICT;
CREATE INDEX IF NOT EXISTS idx_injections_session_at ON injections(session_id, at);

-- 待投递通知：子会话收尾事件入队，父会话 pre-step 排水（重启后仍可补投）
CREATE TABLE IF NOT EXISTS pending_notices (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  parent_id  TEXT    NOT NULL,
  child_id   TEXT    NOT NULL,
  label      TEXT,
  status     TEXT    NOT NULL,            -- 'done' | 'failed' | ...
  reason     TEXT,                        -- 'spawn' | 'post' | ...
  child_turn INTEGER,                     -- 事件带来的轮次，用于去重
  created_at TEXT    NOT NULL,
  delivered_at TEXT                        -- NULL = 未投递
) STRICT;
CREATE INDEX IF NOT EXISTS idx_notices_pending ON pending_notices(parent_id, delivered_at);

-- spawn 幂等索引（任务 key → 会话）
CREATE TABLE IF NOT EXISTS spawn_index (
  key        TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen  TEXT NOT NULL
) STRICT;
```

**不强塞进库的东西**：`rules.json`、`nudges.json`（人可读、可手改、测试有字节断言）。库里只存它们的
**增删改历史（可选，二期）**，不做主存储。

## 3. 写入路径与降级

- 每次注入：`INSERT INTO injections ...`，**失败不抛**（吞掉并回退到 JSONL 追加），注入本身绝不因为库坏掉而丢；
- 入队通知：先 INSERT，再更新内存 Map；排水时 `UPDATE ... SET delivered_at`；
- 所有 SQL 用**预编译语句**（`db.prepare`）缓存，避免每轮解析；
- 单进程写，WAL + `busy_timeout` 足够；不引入连接池。

## 4. 迁移与回滚

- v1 首次建库：如果存在旧的 `inject-debug.jsonl`，**导入后改名**为 `inject-debug.jsonl.imported`（不删数据，留证据）；
- 降级：删掉 `dbPath` 三个文件即可回到 JSONL 路径（代码在 `dbEnabled=false` 或打开失败时自动走老路）；
- `user_version` 高于当前 → 拒绝打开 + 日志一行，插件继续用 JSONL（不阻塞用户）。

## 5. 为什么不把规则搬进去（现在）

| 理由 | 说明 |
|---|---|
| 手改 | 用户可以 `notepad rules.json` 直接改；SQLite 要装工具 |
| 可审计 | git diff 能看出规则改了哪句；二进制库不能 |
| 测试契约 | 验收脚本对 `rules.json` / `nudges.json` 有字节级断言（包括真机 SHA256），搬库会破坏 |
| 体积 | 规则几 KB，SQLite 的收益是 0，成本是迁移风险 |

## 6. 风险清单

1. `node:sqlite` 在 Node 24 仍标 **Experimental**（会打警告）：所有调用包在 try/catch，失败即降级；
2. Windows 上 WAL 需要同目录可写：目录 `D:\ds_work\vibe-bridge\` 已检查可写；
3. 库被别的进程锁住：`busy_timeout=2000` + 失败降级；
4. 时间字段统一 ISO8601 UTC 字符串（好排序、好跨时区），不用本地时间。

## 7. 验收

- 建库后 `PRAGMA application_id` 与 `user_version` 正确；
- 注入一次 → `injections` 增一行，字段与 JSONL 一致；
- 入队 → 重启（新 ctx 读同一个库）→ 排水能拿到那条通知；
- 把 `dbPath` 指到不可写路径 → 插件仍能注入（走 JSONL），且不抛错。
