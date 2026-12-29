-- A paper that an AI lab keeps on GitHub has no DOI to find it by, so where to read it is kept with it: its page, its PDF, and
-- where its main result is proved in Lean.
ALTER TABLE records ADD COLUMN link text, ADD COLUMN pdf text, ADD COLUMN proof text;
CREATE INDEX records_labs ON records(paper) WHERE link IS NOT NULL;
