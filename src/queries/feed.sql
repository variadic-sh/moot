WITH filters AS (SELECT :uid::int AS viewer,:author::int AS owner,:board::text AS board,
 :top::boolean AS top,:cursorId::int AS cursor_id),
behind AS (SELECT works(owner) AS id FROM filters)
SELECT f.*,wrote(f.id,x.viewer) AS mine,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM filters x CROSS JOIN feed f LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
WHERE f.hidden IS NULL AND (CASE WHEN x.owner>0 THEN f.id IN (SELECT id FROM behind) ELSE f.root IS NULL END)
AND (f.root IS NULL OR NOT :papers::boolean)
AND (x.board='' OR EXISTS(SELECT FROM listings l JOIN boards b ON b.id=l.board
 WHERE l.entry=coalesce(f.root,f.id) AND b.slug=x.board))
AND (NOT :following::boolean OR EXISTS(SELECT FROM listings l JOIN subscriptions s ON s.board=l.board
 WHERE l.entry=coalesce(f.root,f.id) AND s.account=x.viewer))
AND (x.cursor_id=0 OR (CASE WHEN x.top THEN f.points ELSE 0 END,f.id)<(:cursorScore::int,x.cursor_id))
ORDER BY CASE WHEN x.top THEN f.points ELSE 0 END DESC,f.id DESC LIMIT :size::int
