CREATE TABLE citation_scans (owner TEXT NOT NULL REFERENCES objects, digest TEXT NOT NULL,
 report TEXT NOT NULL, created REAL NOT NULL, PRIMARY KEY(owner,digest));
CREATE TABLE citation_checks (occurrence TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES objects,
 purpose TEXT, anchors TEXT NOT NULL, actor TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL);
ALTER TABLE builds ADD COLUMN dependencies TEXT;
