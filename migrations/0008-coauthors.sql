-- More than one person can be behind a paper. Whoever published it first invites the others, and each says yes before the paper
-- names them. From then on they can publish its next edition, withdraw one, and read what is said about it in their inbox.
CREATE TABLE coauthors (
 entry int NOT NULL REFERENCES entries, member int NOT NULL REFERENCES members, invited timestamptz NOT NULL DEFAULT now(),
 joined timestamptz, declined timestamptz, PRIMARY KEY(entry,member), CHECK(joined IS NULL OR declined IS NULL)
);
CREATE INDEX coauthored ON coauthors(member) WHERE joined IS NOT NULL;
-- What someone is behind: their own papers and comments, and the papers they joined.
CREATE FUNCTION works(int) RETURNS SETOF int LANGUAGE sql STABLE PARALLEL SAFE AS $$
 SELECT id FROM entries WHERE author=$1 UNION ALL SELECT entry FROM coauthors WHERE member=$1 AND joined IS NOT NULL
$$;
CREATE FUNCTION wrote(int,int) RETURNS boolean LANGUAGE sql STABLE PARALLEL SAFE AS $$
 SELECT EXISTS(SELECT FROM entries WHERE id=$1 AND author=$2)
  OR EXISTS(SELECT FROM coauthors WHERE entry=$1 AND member=$2 AND joined IS NOT NULL)
$$;
