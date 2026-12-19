UPDATE tags SET approved=now() WHERE id=:id::int AND approved IS NULL
 AND (SELECT sum(value) FROM ballots WHERE tag=tags.id)>=3 RETURNING name
