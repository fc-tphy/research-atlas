CREATE TABLE note_locations(owner TEXT PRIMARY KEY REFERENCES objects, path TEXT NOT NULL UNIQUE);
CREATE TABLE feedback(id TEXT PRIMARY KEY, work TEXT REFERENCES objects, scope TEXT NOT NULL DEFAULT '',
 topic TEXT, choice TEXT NOT NULL, reason TEXT, created REAL NOT NULL);
CREATE INDEX feedback_scope ON feedback(scope,work);
CREATE TABLE activity(id TEXT PRIMARY KEY, object TEXT REFERENCES objects, kind TEXT, data TEXT, created REAL);
