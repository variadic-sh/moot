WITH x AS (SELECT :uid::int AS viewer)
SELECT f.*,wrote(f.id,x.viewer) AS mine,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM feed f CROSS JOIN x LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
WHERE f.id=:id::int LIMIT 1
