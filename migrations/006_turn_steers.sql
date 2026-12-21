CREATE TABLE turn_steers (
    id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), prompt TEXT NOT NULL,
    payload TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '', created REAL NOT NULL
);
CREATE INDEX turn_steers_delivery ON turn_steers(run,state,created);
