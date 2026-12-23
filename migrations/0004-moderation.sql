-- What a moderator, or the author of a comment, took down. It is hidden at once and erased later, so that an appeal can
-- still bring it back. Its address, date, and fingerprint stay.
CREATE TABLE removals (
 entry int PRIMARY KEY REFERENCES entries, moderator int REFERENCES members, reason text NOT NULL, note text NOT NULL,
 created timestamptz NOT NULL DEFAULT now(), due timestamptz NOT NULL, erased timestamptz
);
CREATE TABLE reports (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, entry int NOT NULL REFERENCES entries,
 reporter int NOT NULL REFERENCES members, reason text NOT NULL, detail text NOT NULL,
 created timestamptz NOT NULL DEFAULT now(), closed timestamptz
);
CREATE UNIQUE INDEX open_reports ON reports(entry,reporter) WHERE closed IS NULL;
-- A strike counts for 90 days, unless it is lifted. A severe one suspends the account until it is.
CREATE TABLE strikes (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, account int NOT NULL REFERENCES members,
 entry int NOT NULL REFERENCES entries, moderator int NOT NULL REFERENCES members, reason text NOT NULL,
 note text NOT NULL, severe boolean NOT NULL, created timestamptz NOT NULL DEFAULT now(),
 appeal text, answer text, lifted timestamptz
);
CREATE INDEX strikes_account ON strikes(account,id);
-- Until when someone may not post: a week after a second strike, and with a third until the oldest one ends.
CREATE FUNCTION barred(who int) RETURNS timestamptz LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN bool_or(severe) THEN 'infinity' WHEN count(*)>2 THEN min(created)+interval '90 days'
  WHEN count(*)=2 AND max(created)>now()-interval '7 days' THEN max(created)+interval '7 days' END
 FROM strikes WHERE account=who AND lifted IS NULL AND (severe OR created>now()-interval '90 days')
$$;

-- An erased edition keeps its row, with nothing in it.
ALTER TABLE editions DROP CONSTRAINT editions_check,
 ADD CONSTRAINT editions_check CHECK(manifest='{}' OR digest=encode(sha256(convert_to(manifest,'UTF8')),'hex'));
CREATE OR REPLACE FUNCTION immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF current_setting('openken.erasing',true)='on' THEN RETURN NULL; END IF;
 RAISE EXCEPTION 'immutable archive record';
END $$;
-- Which records use a file, for when one of them is erased.
CREATE INDEX edition_files ON editions USING gin((manifest::jsonb->'files') jsonb_path_ops);
CREATE INDEX draft_files ON drafts USING gin((manifest::jsonb->'files') jsonb_path_ops);
CREATE INDEX evidence_files ON entries((evidence->>'sha256')) WHERE evidence IS NOT NULL;
ALTER TABLE drafts ADD COLUMN updated timestamptz NOT NULL DEFAULT now();

-- Only some votes earn their author reputation. credit is the sum of those.
ALTER TABLE entries ADD COLUMN credit int NOT NULL DEFAULT 0;
UPDATE entries SET credit=points;
ALTER TABLE reactions ADD COLUMN counts boolean NOT NULL DEFAULT false;
UPDATE reactions SET counts=vote<>0;
ALTER TABLE members ADD COLUMN orcid text UNIQUE;

DROP VIEW feed;
CREATE VIEW feed AS
 SELECT e.id,e.author,e.agent,e.parent,e.root,e.rev,e.created,e.points,e.backers,e.replies,e.edition,
 e.kind,e.start,e.stop,CASE WHEN x.entry IS NULL THEN e.quote END AS quote,
 CASE WHEN x.entry IS NULL THEN e.evidence END AS evidence,
 CASE WHEN x.entry IS NULL THEN r.title ELSE '' END AS title,CASE WHEN x.entry IS NULL THEN r.body ELSE '' END AS body,
 x.reason AS removed,coalesce(x.created,tx.created) AS hidden,
 u.handle,u.name,u.reputation,
 coalesce(d.result,0) AS result,CASE WHEN d.result<>0 THEN d.reason END AS reason,
 v.paper,v.number,v.manifest::jsonb->>'byline' AS byline,f.filename AS plot,f.position AS plot_idx,
 tr.title AS thread_title,pu.handle AS replying_to,
 coalesce((SELECT boards FROM listed WHERE entry=coalesce(e.root,e.id)),'[]') AS boards
 FROM entries e JOIN revisions r ON r.entry=e.id AND r.rev=e.rev
 JOIN members u ON u.id=e.author
 JOIN editions v ON v.id=e.edition
 LEFT JOIN decisions d ON d.entry=e.id AND d.rev=e.rev
 LEFT JOIN plots f ON f.edition=e.edition AND e.root IS NULL
 LEFT JOIN removals x ON x.entry=e.id LEFT JOIN removals tx ON tx.entry=e.root
 LEFT JOIN entries t ON t.id=e.root LEFT JOIN revisions tr ON tr.entry=t.id AND tr.rev=t.rev
 LEFT JOIN entries p ON p.id=e.parent LEFT JOIN members pu ON pu.id=p.author;
