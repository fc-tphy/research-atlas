CREATE TABLE objects (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}',
 rev INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0,
 created REAL NOT NULL, updated REAL NOT NULL
);
CREATE INDEX object_list ON objects(kind,deleted,updated DESC);
CREATE TABLE edges (
 id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES objects, target TEXT NOT NULL REFERENCES objects,
 kind TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', data TEXT NOT NULL, created REAL NOT NULL,
 UNIQUE(source,target,kind,scope)
);
CREATE INDEX edge_target ON edges(target);
CREATE INDEX edge_scope ON edges(scope);
CREATE TABLE identifiers (scheme TEXT, value TEXT, work TEXT NOT NULL REFERENCES objects, PRIMARY KEY(scheme,value));
CREATE TABLE citekeys (key TEXT COLLATE BINARY PRIMARY KEY, work TEXT NOT NULL REFERENCES objects);
CREATE TABLE sources (provider TEXT, external_id TEXT, work TEXT NOT NULL REFERENCES objects,
 raw TEXT NOT NULL, remote_version TEXT, fetched REAL NOT NULL, PRIMARY KEY(provider,external_id));
CREATE TABLE versions (id TEXT PRIMARY KEY, work TEXT NOT NULL REFERENCES objects, label TEXT NOT NULL, UNIQUE(work,label));
CREATE TABLE assets (id TEXT PRIMARY KEY, version TEXT NOT NULL REFERENCES versions, filename TEXT NOT NULL,
 sha TEXT NOT NULL, size INTEGER NOT NULL, rel TEXT NOT NULL, state TEXT NOT NULL, origin TEXT NOT NULL,
 pages INTEGER, error TEXT, UNIQUE(version,sha));
CREATE INDEX asset_sha ON assets(sha);
CREATE TABLE passages (id TEXT PRIMARY KEY, object TEXT NOT NULL REFERENCES objects, asset TEXT, page INTEGER,
 body TEXT NOT NULL, category TEXT NOT NULL);
CREATE INDEX passage_parent ON passages(object);
CREATE VIRTUAL TABLE fts USING fts5(terms, content='');
CREATE TABLE files (owner TEXT NOT NULL REFERENCES objects, name TEXT NOT NULL, rev INTEGER NOT NULL,
 sha TEXT NOT NULL, PRIMARY KEY(owner,name));
CREATE TABLE revisions (owner TEXT, name TEXT, rev INTEGER, body BLOB NOT NULL, sha TEXT NOT NULL,
 actor TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY(owner,name,rev));
CREATE TABLE changes (id TEXT PRIMARY KEY, kind TEXT, scope TEXT, before TEXT, after TEXT, diff TEXT,
 actor TEXT, run TEXT, status TEXT, created REAL);
CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, idem TEXT UNIQUE, scope TEXT,
 status TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER DEFAULT 0, attempt INTEGER DEFAULT 0,
 token TEXT, expires REAL, available REAL, result TEXT, error TEXT, created REAL, updated REAL);
CREATE INDEX job_claim ON jobs(status,available,created);
CREATE TABLE builds (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES objects, seq INTEGER NOT NULL,
 manifest TEXT NOT NULL, digest TEXT NOT NULL, entry TEXT NOT NULL, engine TEXT NOT NULL, args TEXT,
 status TEXT NOT NULL, log TEXT DEFAULT '', pdf TEXT, created REAL NOT NULL, UNIQUE(owner,seq));
CREATE TABLE conversations (id TEXT PRIMARY KEY, workspace TEXT, scope TEXT, title TEXT, thread TEXT,
 context_key TEXT, previous_thread TEXT, created REAL);
CREATE TABLE runs (id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations, task TEXT NOT NULL,
 snapshot TEXT NOT NULL, backend TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL,
 thread TEXT, turn TEXT, answer TEXT DEFAULT '', usage TEXT, error TEXT, created REAL, ended REAL);
CREATE UNIQUE INDEX active_conversation ON runs(conversation) WHERE status IN ('queued','running','waiting');
CREATE TABLE events (cursor INTEGER PRIMARY KEY AUTOINCREMENT, run TEXT REFERENCES runs, type TEXT NOT NULL,
 data TEXT NOT NULL, created REAL NOT NULL);
CREATE INDEX run_cursor ON events(run,cursor);
CREATE TABLE approvals (id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs, method TEXT, request TEXT, decision TEXT);
CREATE TABLE receipts (key TEXT PRIMARY KEY, input_hash TEXT, result TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE sync (key TEXT PRIMARY KEY, state TEXT NOT NULL);
CREATE TABLE embeddings (passage TEXT, space TEXT, hash TEXT, vector TEXT, PRIMARY KEY(passage,space));
