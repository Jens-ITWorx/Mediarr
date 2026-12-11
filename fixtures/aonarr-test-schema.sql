-- Synthetic compatibility fixture. This is intentionally a minimal test contract, not copied donor
-- source. It contains only columns consumed by the migration reader and may be extended by tests.
CREATE TABLE media_items (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, sort_title TEXT, year INTEGER,
  overview TEXT, poster_url TEXT, external_ids TEXT, path TEXT, root_folder_id INTEGER,
  quality_profile_id INTEGER, monitored INTEGER DEFAULT 0, has_file INTEGER DEFAULT 0,
  quality TEXT, protected INTEGER DEFAULT 0, status TEXT, added_at TEXT, release_date TEXT
);
CREATE TABLE episodes (
  id INTEGER PRIMARY KEY, media_item_id INTEGER NOT NULL, season_number INTEGER NOT NULL,
  episode_number INTEGER NOT NULL, title TEXT, air_date TEXT, overview TEXT,
  monitored INTEGER DEFAULT 0, has_file INTEGER DEFAULT 0, quality TEXT, file_path TEXT
);
CREATE TABLE sub_items (
  id INTEGER PRIMARY KEY, media_item_id INTEGER NOT NULL, title TEXT NOT NULL, release_date TEXT,
  external_id TEXT, external_provider TEXT, monitored INTEGER DEFAULT 0,
  has_file INTEGER DEFAULT 0, quality TEXT, file_path TEXT
);
CREATE TABLE root_folders (id INTEGER PRIMARY KEY, path TEXT NOT NULL, media_type TEXT);
CREATE TABLE quality_profiles (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, allowed_qualities TEXT, cutoff TEXT,
  min_format_score INTEGER
);
CREATE TABLE qualities (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, rank INTEGER NOT NULL,
  min_size_mb REAL, max_size_mb REAL, preferred_size_mb REAL
);
CREATE TABLE custom_formats (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, patterns TEXT, media_types TEXT, trash_id TEXT
);
CREATE TABLE indexers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL, url TEXT NOT NULL,
  api_key TEXT, categories TEXT, media_types TEXT, enabled INTEGER DEFAULT 1,
  priority INTEGER, config TEXT
);
CREATE TABLE download_clients (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, host TEXT, port INTEGER,
  use_ssl INTEGER DEFAULT 0, username TEXT, password TEXT, api_key TEXT, category TEXT,
  enabled INTEGER DEFAULT 1, audio_only INTEGER DEFAULT 0
);
CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
