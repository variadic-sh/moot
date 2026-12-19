SELECT b.*,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM board b LEFT JOIN reactions a ON a.entry=b.id AND a.rev=b.rev AND a.actor=:uid::int
WHERE b.id=:id::int LIMIT 1
