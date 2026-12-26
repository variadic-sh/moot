-- When someone looked for a paper from elsewhere that was not here yet. Papers a load brought in have none.
ALTER TABLE records ADD COLUMN opened timestamptz;
