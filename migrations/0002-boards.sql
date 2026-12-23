-- A paper is the only thing that is published. It goes on one or more boards, each a field of research, and keeps one
-- discussion through all of its editions. Boards take the place of tags, and comments that of replies and margin notes.
DO $$ BEGIN
 IF EXISTS(SELECT FROM entries WHERE root IS NULL AND edition IS NULL) OR EXISTS(SELECT FROM editions WHERE number>1) THEN
  RAISE EXCEPTION 'This database has posts that are not papers, or papers with several threads.';
 END IF;
END $$;
DO $$
DECLARE tbl text;
BEGIN
 FOREACH tbl IN ARRAY ARRAY['editions','blobs','notes','events','activity','revisions','karma_log','citations','entry_tags'] LOOP
  EXECUTE format('DROP TRIGGER frozen ON %I',tbl);
 END LOOP;
END $$;
DROP VIEW board;
DROP VIEW tagged_entries;

ALTER TABLE members DROP COLUMN agent, DROP COLUMN token, DROP COLUMN board_access, DROP COLUMN IF EXISTS draft_access,
 ADD COLUMN name text;
ALTER TABLE members RENAME score TO reputation;
ALTER TABLE karma_log RENAME TO reputation_log;
ALTER INDEX personal_karma RENAME TO reputation_history;
CREATE OR REPLACE FUNCTION award() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE members SET reputation=reputation+NEW.delta WHERE id=NEW.account;
 RETURN NEW;
END $$;

-- The names in permissions mean what src/tokens.ts says they mean in this version.
CREATE TABLE tokens (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, account int NOT NULL REFERENCES members,
 name text NOT NULL, hash text UNIQUE NOT NULL, tail text NOT NULL, version int NOT NULL, permissions text[] NOT NULL,
 created timestamptz NOT NULL DEFAULT now(), expires timestamptz, used timestamptz, revoked timestamptz
);
CREATE INDEX tokens_account ON tokens(account,id);

ALTER TABLE tags RENAME TO boards;
ALTER TABLE boards RENAME approved TO opened;
ALTER INDEX tag_name RENAME TO board_name;
ALTER TABLE boards ADD COLUMN slug text, ADD COLUMN field text;
ALTER TABLE ballots RENAME tag TO board;
ALTER TABLE subscriptions RENAME tag TO board;
ALTER TABLE entry_tags RENAME TO listings;
ALTER TABLE listings RENAME tag TO board;
ALTER INDEX tagged RENAME TO board_papers;
CREATE TEMP TABLE named ON COMMIT DROP AS SELECT field, unnest(names) AS name FROM (VALUES
 ('Mathematics',ARRAY['Mathematics','Algebra','Algebraic geometry','Analysis','Category theory','Combinatorics','Differential equations','Dynamical systems','Geometry','Graph theory','Logic','Number theory','Numerical analysis','Optimization','Probability','Statistics','Topology']),
 ('Computer science',ARRAY['Computer science','Algorithms','Artificial intelligence','Computational complexity','Computer graphics','Computer vision','Cryptography','Databases','Distributed systems','Human-computer interaction','Machine learning','Natural language processing','Programming languages','Robotics','Security','Software engineering']),
 ('Physics',ARRAY['Physics','Condensed matter','Fluid dynamics','High energy physics','Nuclear physics','Optics','Plasma physics','Quantum physics','Relativity','Statistical mechanics']),
 ('Space and Earth',ARRAY['Astronomy','Atmospheric science','Climate science','Cosmology','Geology','Geophysics','Hydrology','Oceanography','Planetary science']),
 ('Chemistry',ARRAY['Chemistry','Biochemistry','Inorganic chemistry','Materials science','Organic chemistry','Physical chemistry']),
 ('Biology',ARRAY['Biology','Bioinformatics','Cell biology','Ecology','Evolution','Genetics','Microbiology','Molecular biology','Neuroscience','Plant science']),
 ('Medicine',ARRAY['Medicine','Epidemiology','Immunology','Oncology','Pharmacology','Public health']),
 ('Engineering',ARRAY['Engineering','Aerospace engineering','Biomedical engineering','Chemical engineering','Civil engineering','Control systems','Electrical engineering','Energy','Mechanical engineering']),
 ('Social science',ARRAY['Anthropology','Economics','Education','Finance','Linguistics','Political science','Psychology','Sociology']),
 ('Humanities',ARRAY['Archaeology','History','History of science','Law','Philosophy'])
) f(field,names);
INSERT INTO boards(name,opened) SELECT name,now() FROM named ON CONFLICT DO NOTHING;
UPDATE boards b SET field=n.field FROM named n WHERE lower(n.name)=lower(b.name);
UPDATE boards SET field='Other' WHERE field IS NULL;
UPDATE boards SET slug=trim(BOTH '-' FROM regexp_replace(lower(name),'[^a-z0-9]+','-','g'));
ALTER TABLE boards ALTER slug SET NOT NULL, ALTER field SET NOT NULL, ADD UNIQUE(slug);

-- One entry for each paper, whose revisions are its editions, and one for each comment, on the edition it was made on.
ALTER TABLE entries DROP CONSTRAINT entries_check1, DROP CONSTRAINT entries_edition_key,
 ADD COLUMN paper text UNIQUE, ADD COLUMN kind text, ADD COLUMN start int, ADD COLUMN stop int, ADD COLUMN quote text,
 ADD COLUMN evidence jsonb;
UPDATE entries e SET paper=d.paper FROM editions d WHERE d.id=e.edition;
UPDATE entries e SET edition=r.edition,kind='Comment' FROM entries r WHERE r.id=e.root;
UPDATE entries e SET edition=n.edition,kind=n.kind,start=n.start,stop=n.stop,quote=n.quote,evidence=n.evidence
 FROM notes n WHERE n.id=e.note;
ALTER TABLE entries DROP COLUMN note, DROP COLUMN current, ALTER edition SET NOT NULL,
 ADD CHECK((paper IS NULL)=(root IS NOT NULL)), ADD CHECK((kind IS NULL)=(root IS NULL)),
 ADD CHECK((quote IS NULL)=(start IS NULL) AND (quote IS NULL)=(stop IS NULL));
CREATE INDEX feed_recent ON entries(id DESC) WHERE root IS NULL;
CREATE INDEX feed_best ON entries(points DESC,id DESC) WHERE root IS NULL;
CREATE INDEX answers ON entries(parent,id) WHERE root IS NOT NULL;
DROP TABLE events;
DROP TABLE notes;

CREATE VIEW listed AS
 SELECT l.entry,jsonb_agg(jsonb_build_object('slug',b.slug,'name',b.name) ORDER BY l.position) AS boards
 FROM listings l JOIN boards b ON b.id=l.board GROUP BY l.entry;
CREATE VIEW feed AS
 SELECT e.id,e.author,e.agent,e.parent,e.root,e.rev,e.created,e.points,e.backers,e.replies,e.edition,
 e.kind,e.start,e.stop,e.quote,e.evidence,r.title,r.body,u.handle,u.name,u.reputation,
 coalesce(d.result,0) AS result,CASE WHEN d.result<>0 THEN d.reason END AS reason,
 v.paper,v.number,v.manifest::jsonb->>'byline' AS byline,f.filename AS plot,f.position AS plot_idx,
 tr.title AS thread_title,pu.handle AS replying_to,
 coalesce((SELECT boards FROM listed WHERE entry=coalesce(e.root,e.id)),'[]') AS boards
 FROM entries e JOIN revisions r ON r.entry=e.id AND r.rev=e.rev
 JOIN members u ON u.id=e.author
 JOIN editions v ON v.id=e.edition
 LEFT JOIN decisions d ON d.entry=e.id AND d.rev=e.rev
 LEFT JOIN plots f ON f.edition=e.edition AND e.root IS NULL
 LEFT JOIN entries t ON t.id=e.root LEFT JOIN revisions tr ON tr.entry=t.id AND tr.rev=t.rev
 LEFT JOIN entries p ON p.id=e.parent LEFT JOIN members pu ON pu.id=p.author;

DO $$
DECLARE tbl text;
BEGIN
 FOREACH tbl IN ARRAY ARRAY['editions','blobs','activity','revisions','reputation_log','citations'] LOOP
  EXECUTE format('CREATE TRIGGER frozen BEFORE UPDATE OR DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION immutable()',tbl);
 END LOOP;
END $$;
