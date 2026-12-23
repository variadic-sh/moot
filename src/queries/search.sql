WITH x AS (SELECT websearch_to_tsquery('english',fold(:q::text)) AS words,:uid::int AS viewer,:board::text AS board),
found AS (
 SELECT t.id,ts_rank_cd(e.search,x.words,1) AS rank FROM x JOIN editions e ON e.search@@x.words
 JOIN entries t ON t.edition=e.id AND t.root IS NULL
 UNION ALL SELECT c.root,0 FROM x JOIN revisions r ON r.search@@x.words
 JOIN entries c ON c.id=r.entry AND c.rev=r.rev AND c.root IS NOT NULL
 WHERE NOT EXISTS(SELECT FROM removals WHERE entry=c.id)
), best AS (SELECT id,max(rank) AS rank FROM found GROUP BY id)
SELECT f.*,wrote(f.id,x.viewer) AS mine,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM x CROSS JOIN best b JOIN feed f ON f.id=b.id LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
WHERE f.hidden IS NULL AND (x.board='' OR EXISTS(SELECT FROM listings l JOIN boards b ON b.id=l.board
 WHERE l.entry=f.id AND b.slug=x.board))
AND (NOT :following::boolean OR EXISTS(SELECT FROM listings l JOIN subscriptions s ON s.board=l.board
 WHERE l.entry=f.id AND s.account=x.viewer))
ORDER BY CASE :sort::text WHEN 'top' THEN f.points WHEN 'latest' THEN 0 ELSE b.rank END DESC,f.id DESC
LIMIT :size::int OFFSET :skip::int
