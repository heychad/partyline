CREATE TABLE IF NOT EXISTS archive_details (
  id TEXT PRIMARY KEY,
  context TEXT,
  context_note TEXT NOT NULL DEFAULT '',
  gemini_notes TEXT,
  gemini_recording TEXT
);
CREATE TABLE IF NOT EXISTS archive_manual (
  id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  title TEXT NOT NULL,
  started_at TEXT NOT NULL,
  event_json TEXT,
  PRIMARY KEY (id, source_key)
);
CREATE TABLE IF NOT EXISTS archive_account_context (
  account_id TEXT PRIMARY KEY,
  context TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_people (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_speaker_people (
  recording_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  person_id TEXT NOT NULL REFERENCES archive_people(id),
  PRIMARY KEY (recording_id, speaker_id)
);
CREATE TABLE IF NOT EXISTS archive_meetings (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  started_at TEXT NOT NULL,
  context TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS archive_sources (
  meeting_id TEXT NOT NULL REFERENCES archive_meetings(id),
  account_id TEXT NOT NULL,
  PRIMARY KEY (meeting_id, account_id)
);
CREATE TABLE IF NOT EXISTS archive_utterances (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES archive_meetings(id),
  recording_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL,
  speaker TEXT NOT NULL,
  person_id TEXT REFERENCES archive_people(id),
  start REAL NOT NULL,
  end REAL NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS archive_utterances_order ON archive_utterances(meeting_id, start, id);
CREATE INDEX IF NOT EXISTS archive_utterances_person ON archive_utterances(person_id, meeting_id);
CREATE INDEX IF NOT EXISTS archive_meetings_date ON archive_meetings(started_at);
CREATE VIRTUAL TABLE IF NOT EXISTS archive_fts USING fts5(
  meeting_id UNINDEXED, utterance_id UNINDEXED, content, tokenize='unicode61'
);
