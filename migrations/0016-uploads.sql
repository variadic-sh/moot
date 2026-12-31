-- What each account sent to storage in the last day, to notice when it grows fast. A file someone deleted since still counts,
-- because a copy of it is kept for a while.
CREATE TABLE uploads (account int NOT NULL REFERENCES members, bytes bigint NOT NULL, at timestamptz NOT NULL DEFAULT now());
