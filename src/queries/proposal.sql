SELECT id,name,proposer,approved FROM tags WHERE id=:id::int FOR UPDATE
