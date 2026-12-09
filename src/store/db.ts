import { DatabaseSync } from 'node:sqlite'

export type Db = DatabaseSync

interface Migration {
  version: number
  sql: string
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS events (
        id                TEXT PRIMARY KEY,
        type              TEXT NOT NULL,
        at                INTEGER NOT NULL,
        received_by       TEXT NOT NULL,
        send_as           TEXT NOT NULL,
        actor_id          TEXT,
        actor_relation    TEXT,
        actor_name        TEXT,
        work_id           TEXT,
        work_author_id    TEXT,
        thread_id         TEXT,
        comment_id        TEXT,
        parent_comment_id TEXT,
        reply_target_id   TEXT,
        group_id          TEXT,
        conversation_id   TEXT,
        seq               TEXT,
        text              TEXT,
        source            TEXT NOT NULL,
        confidence        TEXT NOT NULL,
        locator           TEXT,
        status            TEXT NOT NULL DEFAULT 'new'
      );

      CREATE TABLE IF NOT EXISTS event_keys (
        key      TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_event_keys_event ON event_keys(event_id);
      CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
      CREATE INDEX IF NOT EXISTS idx_events_work ON events(work_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id              TEXT PRIMARY KEY,
        event_id        TEXT NOT NULL,
        session_key     TEXT NOT NULL,
        intent          TEXT NOT NULL,
        mode            TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'queued',
        priority        INTEGER NOT NULL DEFAULT 100,
        attempts        INTEGER NOT NULL DEFAULT 0,
        idempotency_key TEXT NOT NULL UNIQUE,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        reason          TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, priority);
      CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_key);

      CREATE TABLE IF NOT EXISTS sends (
        operation_id TEXT PRIMARY KEY,
        event_id     TEXT,
        task_id      TEXT,
        target_json  TEXT NOT NULL,
        status       TEXT NOT NULL,
        message_id   TEXT,
        code         TEXT,
        at           INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sends_event ON sends(event_id);
      CREATE INDEX IF NOT EXISTS idx_sends_at ON sends(at);

      CREATE TABLE IF NOT EXISTS audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        at          INTEGER NOT NULL,
        event_id    TEXT,
        task_id     TEXT,
        stage       TEXT NOT NULL,
        decision    TEXT NOT NULL,
        reason      TEXT,
        detail_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_event ON audit(event_id);
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);

      CREATE TABLE IF NOT EXISTS contacts (
        uid           TEXT PRIMARY KEY,
        relation      TEXT,
        note          TEXT,
        first_seen    INTEGER,
        last_seen     INTEGER,
        strategy_json TEXT
      );

      CREATE TABLE IF NOT EXISTS group_members (
        group_id   TEXT NOT NULL,
        uid        TEXT NOT NULL,
        role       TEXT,
        name       TEXT,
        updated_at INTEGER,
        PRIMARY KEY (group_id, uid)
      );
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS persona (
        id         TEXT NOT NULL,
        version    INTEGER NOT NULL,
        name       TEXT NOT NULL,
        identity   TEXT NOT NULL,
        traits     TEXT NOT NULL DEFAULT '[]',
        style      TEXT NOT NULL DEFAULT '',
        boundaries TEXT NOT NULL DEFAULT '[]',
        interests  TEXT NOT NULL DEFAULT '[]',
        owner_relation TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        active     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (id, version)
      );

      CREATE TABLE IF NOT EXISTS memory_items (
        id          TEXT PRIMARY KEY,
        scope       TEXT NOT NULL,
        contact_uid TEXT,
        kind        TEXT NOT NULL,
        text        TEXT NOT NULL,
        importance  REAL NOT NULL DEFAULT 0.5,
        created_at  INTEGER NOT NULL,
        last_hit_at INTEGER,
        source_ref  TEXT,
        expires_at  INTEGER,
        text_hash   TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_scope ON memory_items(scope, kind);
      CREATE INDEX IF NOT EXISTS idx_memory_contact ON memory_items(contact_uid);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_dedupe ON memory_items(scope, text_hash);

      CREATE TABLE IF NOT EXISTS contact_profile (
        uid        TEXT PRIMARY KEY,
        relation   TEXT,
        summary    TEXT,
        facts_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER
      );
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS relationship (
        uid            TEXT PRIMARY KEY,
        affinity       REAL NOT NULL DEFAULT 0.5,
        interactions   INTEGER NOT NULL DEFAULT 0,
        last_interact  INTEGER,
        notes          TEXT,
        updated_at     INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mood_state (
        id         TEXT PRIMARY KEY,
        value      REAL NOT NULL DEFAULT 0,
        label      TEXT NOT NULL DEFAULT 'neutral',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS video_cache (
        work_id         TEXT NOT NULL,
        media_version   TEXT NOT NULL,
        model_version   TEXT NOT NULL,
        summary         TEXT,
        timeline_json   TEXT,
        asr             TEXT,
        ocr             TEXT,
        frames_json     TEXT,
        created_at      INTEGER NOT NULL,
        PRIMARY KEY (work_id, media_version, model_version)
      );
      CREATE INDEX IF NOT EXISTS idx_video_cache_work ON video_cache(work_id);
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE events ADD COLUMN mentioned_json TEXT;
      ALTER TABLE tasks ADD COLUMN condition TEXT;

      CREATE TABLE IF NOT EXISTS drafts (
        id          TEXT PRIMARY KEY,
        task_id     TEXT,
        event_id    TEXT,
        session_key TEXT,
        target_json TEXT,
        content     TEXT NOT NULL,
        status      TEXT NOT NULL DEFAULT 'pending',
        edited      INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        reason      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_drafts_status ON drafts(status, created_at);
    `,
  },
  {
    version: 5,
    sql: `
      -- 增量游标：重启后从上次位置继续，不重放全部历史
      CREATE TABLE IF NOT EXISTS cursors (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      -- 群成员档案（群聊身份识别 + 跨会话联系人关联）
      CREATE TABLE IF NOT EXISTS group_members (
        group_id   TEXT NOT NULL,
        uid        TEXT NOT NULL,
        name       TEXT,
        role       TEXT,
        updated_at INTEGER,
        PRIMARY KEY (group_id, uid)
      );
    `,
  },
  {
    version: 6,
    sql: `
      -- 明确失败任务自动退避重试（uncertain 绝不进入 retry_wait）
      ALTER TABLE tasks ADD COLUMN next_retry_at INTEGER;
      ALTER TABLE tasks ADD COLUMN last_error TEXT;
      CREATE INDEX IF NOT EXISTS idx_tasks_retry ON tasks(status, next_retry_at);
    `,
  },
  {
    version: 7,
    sql: `
      -- 对齐 AuraBot：抖音私信/群聊/作品评论映射到 DSH 侧栏持久会话
      CREATE TABLE IF NOT EXISTS dsh_sessions (
        session_key    TEXT PRIMARY KEY,
        dsh_session_id TEXT NOT NULL,
        workspace_id   TEXT NOT NULL,
        title          TEXT NOT NULL,
        surface        TEXT NOT NULL,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dsh_sessions_updated ON dsh_sessions(updated_at DESC);
      -- 持久化入站非文本附件（图片/表情/语音/分享卡片元数据），确保 getEvent 完整恢复
      ALTER TABLE events ADD COLUMN attachments_json TEXT;
    `,
  },
]

export function openDb(path = ':memory:'): Db {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  migrate(db)
  return db
}

export function migrate(db: Db): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT)')
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get('version') as
    | { value: string }
    | undefined
  let current = row ? Number(row.value) : 0
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    db.exec('BEGIN')
    try {
      db.exec(m.sql)
      db.prepare('INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
        'version',
        String(m.version),
      )
      db.exec('COMMIT')
      current = m.version
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  return current
}

export function schemaVersion(db: Db): number {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get('version') as
    | { value: string }
    | undefined
  return row ? Number(row.value) : 0
}
