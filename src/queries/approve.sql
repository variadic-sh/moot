UPDATE boards SET opened=now() WHERE id=:id::int AND opened IS NULL
 AND (:now::boolean OR (SELECT sum(value) FROM ballots WHERE board=boards.id)>=3) RETURNING name
