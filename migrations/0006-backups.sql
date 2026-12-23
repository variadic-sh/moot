-- Each nightly copy of this database, once it is stored.
CREATE TABLE backups (name text PRIMARY KEY, bytes bigint NOT NULL, created timestamptz NOT NULL DEFAULT now());
