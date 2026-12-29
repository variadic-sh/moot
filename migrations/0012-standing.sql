-- How much a vote is worth to an author depends on the voter: nothing from a new account, and up to 3 from someone with a lot of
-- reputation. credit is the sum of what an entry's votes are worth. counts is left for the server that is still running while
-- this one starts.
ALTER TABLE reactions ADD COLUMN weight smallint NOT NULL DEFAULT 0;
UPDATE reactions SET weight=1 WHERE counts;

-- What the votes on an entry have earned its author so far.
ALTER TABLE entries ADD COLUMN paid int NOT NULL DEFAULT 0,
-- What a comment adds to its paper's standing, and what all of a paper's comments add. One from a new account adds less.
 ADD COLUMN talk int NOT NULL DEFAULT 0,
-- Whether someone established wrote a paper here or voted for it. Until then it starts two weeks down in Hot.
 ADD COLUMN vetted boolean NOT NULL DEFAULT false;
-- That is all an author has from an entry, less what decisions about it were worth.
UPDATE entries e SET paid=l.sum-coalesce((SELECT sum(CASE WHEN e.root IS NOT NULL THEN 4*result WHEN result<0 THEN -24 ELSE 12*result END)
  FROM decisions WHERE entry=e.id),0)
 FROM (SELECT a.entry,l.account,sum(l.delta) FROM reputation_log l JOIN activity a ON a.id=l.event GROUP BY 1,2) l
 WHERE l.entry=e.id AND l.account=e.author;
UPDATE entries SET talk=20 WHERE root IS NOT NULL;
UPDATE entries SET talk=20*replies WHERE root IS NULL;
UPDATE entries e SET vetted=true FROM members m WHERE m.id=e.author AND (e.credit>0 OR m.orcid IS NOT NULL OR m.moderator OR m.reputation>=10);
DROP TRIGGER noticed ON entries;
ALTER TABLE entries ALTER attention SET EXPRESSION AS (5*points+10*credit+talk);
ALTER TABLE entries ALTER hot SET EXPRESSION AS (greatest(heat(created,5*points+10*credit+talk),stir)-CASE WHEN vetted OR author IS NULL THEN 0 ELSE 14 END);
CREATE TRIGGER noticed AFTER UPDATE OF points,credit,talk ON entries FOR EACH ROW
 WHEN (NEW.root IS NULL AND NEW.author IS NULL) EXECUTE FUNCTION noticed();

-- People someone follows. Their papers are listed with those of the boards they follow.
CREATE TABLE follows (
 follower int REFERENCES members, followed int REFERENCES members, since timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(follower,followed), CHECK(follower<>followed)
);
CREATE INDEX followers ON follows(followed);

-- The paper a reference names, whichever edition or address it gives. The sweep fills it in for the ones here already.
ALTER TABLE citations ADD COLUMN paper text;
CREATE INDEX cited ON citations(paper) WHERE paper IS NOT NULL;
CREATE INDEX citing ON citations(edition);
-- Whose papers someone's papers cite, once that has earned the other person reputation, and whether they have it now.
CREATE TABLE credits (
 citer int REFERENCES members, author int REFERENCES members, paid boolean NOT NULL DEFAULT true,
 PRIMARY KEY(citer,author), CHECK(citer<>author)
);
CREATE INDEX credited ON credits(author);

-- An ORCID iD that was taken off an account, as a hash. For 30 days only the same account can have it back, so that one iD
-- can't stand behind one account after another.
CREATE TABLE rested (orcid text PRIMARY KEY, account int NOT NULL REFERENCES members, until timestamptz NOT NULL);

-- What a paper from elsewhere cites and what cites it, as OpenAlex has it. All of this can be asked for again.
CREATE TABLE connections (
 paper text PRIMARY KEY, asked timestamptz NOT NULL DEFAULT now(), cites int NOT NULL, cited int NOT NULL, links jsonb NOT NULL
);
-- The comments on papers from elsewhere count the same as before.
UPDATE records r SET here=e.attention FROM entries e WHERE e.paper=r.paper AND e.author IS NULL AND r.here<>e.attention;
