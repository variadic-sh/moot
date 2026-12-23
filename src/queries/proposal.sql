SELECT id,name,slug,proposer,opened FROM boards WHERE id=:id::int FOR UPDATE
