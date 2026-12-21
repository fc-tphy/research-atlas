CREATE TABLE chat_state (
    conversation TEXT PRIMARY KEY REFERENCES conversations(id),
    draft TEXT NOT NULL DEFAULT '{}',
    rev INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    updated REAL NOT NULL
);
CREATE INDEX chat_history ON conversations(workspace,created DESC);
CREATE INDEX conversation_turns ON runs(conversation,created);
CREATE TABLE chat_records (
    object TEXT PRIMARY KEY REFERENCES objects(id),
    workspace TEXT NOT NULL
);
-- Preserve the most recent conversation (and otherwise unclaimed draft) at each old reader binding.
CREATE TEMP TABLE migrated_drafts AS
SELECT d.binding,d.data,COALESCE((
    SELECT c.id FROM reader_threads t JOIN conversations c ON c.id=t.conversation
    WHERE t.binding=d.binding ORDER BY c.created DESC,c.id DESC LIMIT 1
), 'conversation_' || lower(hex(randomblob(10)))) AS conversation
FROM reader_drafts d
WHERE COALESCE(json_extract(d.data,'$.text'),'')<>'' OR json_type(d.data,'$.selection.locator')='object';
INSERT INTO conversations(id,workspace,scope,title,created)
SELECT conversation,'literature','',COALESCE(NULLIF(substr(json_extract(data,'$.text'),1,40),''),'阅读草稿'),strftime('%s','now')
FROM migrated_drafts WHERE conversation NOT IN (SELECT id FROM conversations);
INSERT OR IGNORE INTO reader_threads SELECT conversation,binding FROM migrated_drafts;
INSERT INTO chat_state(conversation,draft,rev,updated) SELECT conversation,data,1,strftime('%s','now') FROM migrated_drafts;
DROP TABLE migrated_drafts;
CREATE TABLE chat_jobs(job TEXT PRIMARY KEY REFERENCES jobs(id), workspace TEXT NOT NULL);
