SELECT f.*,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM feed f LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=:uid::int
WHERE f.id=:id::int LIMIT 1
