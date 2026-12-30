-- An app that someone just allowed to act for them, until it trades its code for a token. Only the hash of the code is kept.
CREATE TABLE grants (
 code text PRIMARY KEY, account int NOT NULL REFERENCES members, app text NOT NULL, back text NOT NULL, challenge text NOT NULL,
 name text NOT NULL, permissions text[] NOT NULL, days text NOT NULL, expires timestamptz NOT NULL
);
