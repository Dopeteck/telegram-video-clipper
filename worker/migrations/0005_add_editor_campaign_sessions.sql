-- Persist the Telegram editor conversation while a campaign brief is being collected.
-- Sessions expire after 30 minutes in application code.
CREATE TABLE IF NOT EXISTS editor_sessions (
  telegram_user_id INTEGER PRIMARY KEY,
  telegram_chat_id INTEGER NOT NULL,
  prompt_message_id INTEGER NOT NULL,
  clip_key TEXT NOT NULL,
  visual_treatment TEXT NOT NULL CHECK (visual_treatment IN ('auto', 'standard', 'podcast_monochrome')),
  edit_preset TEXT NOT NULL CHECK (edit_preset IN ('standard', 'social_shortform')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_editor_sessions_created_at
  ON editor_sessions(created_at);
