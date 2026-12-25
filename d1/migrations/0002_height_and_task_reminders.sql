-- Tanage D1 Migration 0002: Profile height (cm) + Interactive Task Reminders & Hidden Countdown Timers

ALTER TABLE users ADD COLUMN height_cm REAL NOT NULL DEFAULT 170;

CREATE TABLE IF NOT EXISTS task_reminders (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('timeBlock', 'course', 'tutoringSession')),
  entity_id TEXT NOT NULL,
  date_key TEXT NOT NULL,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  start_time_hm TEXT NOT NULL,
  duration_min INTEGER NOT NULL DEFAULT 60,
  start_at_ms INTEGER NOT NULL,
  end_at_ms INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending_ack', 'snoozed', 'acknowledged', 'running', 'done_notified', 'confirmed', 'dismissed'
  )) DEFAULT 'pending_ack',
  snooze_count INTEGER NOT NULL DEFAULT 0,
  snooze_until_ms INTEGER,
  followup_sent_at_ms INTEGER,
  acked_at_ms INTEGER,
  done_notified_at_ms INTEGER,
  confirmed_at_ms INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_reminders_user_date
  ON task_reminders (user_id, date_key, status);

CREATE INDEX IF NOT EXISTS idx_task_reminders_status_due
  ON task_reminders (status, end_at_ms);
