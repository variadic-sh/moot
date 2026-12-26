WITH x AS (SELECT :uid::int AS viewer,:before::int AS before),
behind AS (SELECT works(:author::int) AS id)
SELECT f.*,wrote(f.id,x.viewer) AS mine,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM x CROSS JOIN behind b JOIN feed f ON f.id=b.id
LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
WHERE f.hidden IS NULL AND (f.root IS NULL OR NOT :papers::boolean) AND (x.before=0 OR f.id<x.before)
ORDER BY f.id DESC LIMIT :size::int
