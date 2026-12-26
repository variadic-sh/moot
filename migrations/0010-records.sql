-- Papers that came out somewhere else, described by whoever keeps them. All of a record can be fetched again, so the backups
-- leave these rows out. What people do with one here is an entry like any other, made by the first vote or comment. Such an
-- entry has no author and no edition, because nobody published it here.
ALTER TABLE entries ALTER author DROP NOT NULL, ALTER edition DROP NOT NULL,
 ADD CHECK(CASE WHEN root IS NULL THEN (author IS NULL)=(edition IS NULL) ELSE author IS NOT NULL END);
-- A passage from one is only its words, because its text is not kept here.
DO $$
DECLARE old text;
BEGIN
 SELECT conname INTO STRICT old FROM pg_constraint WHERE conrelid='entries'::regclass AND pg_get_constraintdef(oid) LIKE '%quote IS NULL%';
 EXECUTE format('ALTER TABLE entries DROP CONSTRAINT %I',old);
END $$;
ALTER TABLE entries ADD CHECK((start IS NULL)=(stop IS NULL) AND
 CASE WHEN edition IS NULL THEN start IS NULL ELSE (quote IS NULL)=(start IS NULL) END);

-- Where a paper stands among the others: at the day it came out, and further ahead the more attention it gets. Each doubling
-- of that is worth three days.
CREATE FUNCTION heat(moment timestamptz,attention int) RETURNS float8 LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT extract(epoch FROM moment-timestamptz 'epoch')::float8/86400+3*sign(attention)*ln(1+abs(attention))/ln(2)
$$;
-- An old paper that people start talking about stands with the new ones: "stir" is where its last comment or thread puts it.
ALTER TABLE entries ADD COLUMN stir float8,
 ADD COLUMN attention int NOT NULL GENERATED ALWAYS AS (10*points+20*replies) STORED,
 ADD COLUMN hot float8 NOT NULL GENERATED ALWAYS AS (greatest(heat(created,10*points+20*replies),stir)) STORED;
CREATE INDEX feed_hot ON entries(hot DESC,paper DESC) WHERE root IS NULL AND author IS NOT NULL;

-- A title without its spaces and punctuation, and the last of someone's names.
CREATE FUNCTION alike(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT regexp_replace(lower(fold($1)),'[[:space:][:punct:]]+','','g')
$$;
CREATE FUNCTION surname(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
 SELECT lower(fold(substring($1 FROM '\S+\s*$')))
$$;
CREATE FUNCTION named(text[]) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string($1,', ') $$;
CREATE TABLE records (
 -- An arXiv ID, or else a DOI in lower case. It is the paper's address here.
 paper text PRIMARY KEY,
 -- The DOI of the edition a journal published, for a paper that is better known by the other one.
 doi text, title text NOT NULL, authors text[] NOT NULL, abstract text NOT NULL, created timestamptz NOT NULL,
 venue text, license text, boards int[] NOT NULL DEFAULT '{}',
 -- The attention it has had on other sites, and here.
 elsewhere int NOT NULL DEFAULT 0, here int NOT NULL DEFAULT 0,
 attention int NOT NULL GENERATED ALWAYS AS (here+elsewhere) STORED,
 stir float8,
 hot float8 NOT NULL GENERATED ALWAYS AS (greatest(heat(created,here+elsewhere),stir)) STORED,
 search tsvector NOT NULL GENERATED ALWAYS AS (
  setweight(to_tsvector('english'::regconfig,fold(title)),'A')||
  setweight(to_tsvector('english'::regconfig,fold(named(authors))),'B')||
  to_tsvector('english'::regconfig,fold(abstract))) STORED
);
CREATE INDEX records_hot ON records(hot DESC,paper DESC);
CREATE INDEX records_new ON records(created DESC,paper DESC);
CREATE INDEX records_top ON records(attention DESC,paper DESC);
CREATE INDEX records_doi ON records(doi) WHERE doi IS NOT NULL;
CREATE INDEX records_boards ON records USING gin(boards);
CREATE INDEX records_search ON records USING gin(search);
CREATE INDEX records_title ON records USING gin(to_tsvector('english'::regconfig,fold(title)));
-- Among millions of papers, a search for a word that few of them have is only quick when the planner knows how rare it is.
ALTER TABLE records ALTER search SET STATISTICS 1000;
ALTER INDEX records_title ALTER 1 SET STATISTICS 1000;
-- What a paper's votes and comments here say about it counts where it is listed.
CREATE FUNCTION noticed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE records SET here=NEW.attention,stir=greatest(stir,NEW.stir) WHERE paper=NEW.paper;
 RETURN NEW;
END $$;
CREATE TRIGGER noticed AFTER UPDATE OF points,replies ON entries FOR EACH ROW
 WHEN (NEW.root IS NULL AND NEW.author IS NULL) EXECUTE FUNCTION noticed();
-- How many of them each board has, counted after each load.
ALTER TABLE boards ADD COLUMN records int NOT NULL DEFAULT 0;

-- Threads about a paper on other sites.
CREATE TABLE mentions (
 site text NOT NULL, id text NOT NULL, paper text NOT NULL, points int NOT NULL, comments int NOT NULL,
 created timestamptz NOT NULL, PRIMARY KEY(site,id)
);
CREATE INDEX mentioned ON mentions(paper);
-- How far each source has been read.
CREATE TABLE harvests (source text PRIMARY KEY, since date NOT NULL, through date NOT NULL);

DROP VIEW feed;
CREATE VIEW feed AS
 SELECT e.id,e.author,e.agent,e.parent,e.root,e.rev,coalesce(o.created,e.created) AS created,e.points,e.backers,e.replies,e.edition,
 e.kind,e.start,e.stop,CASE WHEN x.entry IS NULL THEN e.quote END AS quote,
 CASE WHEN x.entry IS NULL THEN e.evidence END AS evidence,
 CASE WHEN x.entry IS NULL THEN coalesce(o.title,r.title) ELSE '' END AS title,CASE WHEN x.entry IS NULL THEN r.body ELSE '' END AS body,
 x.reason AS removed,coalesce(x.created,tx.created) AS hidden,
 u.handle,u.name,u.reputation,
 coalesce(d.result,0) AS result,CASE WHEN d.result<>0 THEN d.reason END AS reason,
 coalesce(e.paper,t.paper) AS paper,v.number,v.manifest::jsonb->>'byline' AS byline,f.filename AS plot,f.position AS plot_idx,
 tr.title AS thread_title,pu.handle AS replying_to,
 coalesce((SELECT boards FROM listed WHERE entry=coalesce(e.root,e.id)),'[]') AS boards,
 CASE WHEN x.entry IS NULL THEN w.reason END AS withdrawn,w.created AS withdrew,
 o.authors,o.venue
 FROM entries e JOIN revisions r ON r.entry=e.id AND r.rev=e.rev
 LEFT JOIN records o ON o.paper=e.paper AND e.author IS NULL
 LEFT JOIN members u ON u.id=e.author
 LEFT JOIN editions v ON v.id=e.edition
 LEFT JOIN decisions d ON d.entry=e.id AND d.rev=e.rev
 LEFT JOIN withdrawals w ON w.entry=e.id AND w.rev=e.rev
 LEFT JOIN plots f ON f.edition=e.edition AND e.root IS NULL
 LEFT JOIN removals x ON x.entry=e.id LEFT JOIN removals tx ON tx.entry=e.root
 LEFT JOIN entries t ON t.id=e.root LEFT JOIN revisions tr ON tr.entry=t.id AND tr.rev=t.rev
 LEFT JOIN entries p ON p.id=e.parent LEFT JOIN members pu ON pu.id=p.author;
