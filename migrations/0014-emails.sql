-- Whether someone wants an email when others answer them, the last thing one told them of, and when.
ALTER TABLE members ADD COLUMN emails boolean NOT NULL DEFAULT true, ADD COLUMN mailed int NOT NULL DEFAULT 0,
 ADD COLUMN mailed_at timestamptz;
-- Nobody gets an email about what happened before there were any.
UPDATE members SET mailed=coalesce((SELECT max(id) FROM activity),0);
CREATE INDEX recent ON activity(created);
