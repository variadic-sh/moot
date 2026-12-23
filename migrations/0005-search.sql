-- Search by word, in any order and with or without accents, ranked by where the words are. A paper's first line is its title.
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE FUNCTION fold(words text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $$
 SELECT public.unaccent('public.unaccent'::regdictionary,words)
$$;
ALTER TABLE editions ADD COLUMN search tsvector GENERATED ALWAYS AS (
 setweight(to_tsvector('english'::regconfig,fold(split_part(body,E'\n',1))),'A')||
 to_tsvector('english'::regconfig,fold(left(body,200000)))) STORED;
CREATE INDEX edition_search ON editions USING gin(search);
ALTER TABLE revisions ADD COLUMN search tsvector GENERATED ALWAYS AS (to_tsvector('english'::regconfig,fold(body))) STORED;
CREATE INDEX comment_search ON revisions USING gin(search);

-- The last thing in someone's inbox when they last looked.
ALTER TABLE members ADD COLUMN seen int NOT NULL DEFAULT 0;
UPDATE members SET seen=coalesce((SELECT max(id) FROM activity),0);
