WITH filters AS (SELECT :uid::int AS viewer,:author::int AS owner,:board::text AS board,
 :top::boolean AS top,:cursorId::int AS cursor_id,lower(:q::text) AS term)
SELECT f.*,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM filters x CROSS JOIN feed f LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
WHERE f.hidden IS NULL AND (CASE WHEN x.owner>0 THEN f.author=x.owner ELSE f.root IS NULL END)
AND (x.board='' OR EXISTS(SELECT FROM listings l JOIN boards b ON b.id=l.board
 WHERE l.entry=coalesce(f.root,f.id) AND b.slug=x.board))
AND (NOT :following::boolean OR EXISTS(SELECT FROM listings l JOIN subscriptions s ON s.board=l.board
 WHERE l.entry=coalesce(f.root,f.id) AND s.account=x.viewer))
AND (x.term='' OR strpos(lower(concat_ws(' ',f.title,f.body,f.byline,f.handle)),x.term)>0
 OR EXISTS(SELECT FROM editions e WHERE f.root IS NULL AND e.id=f.edition AND strpos(lower(e.body),x.term)>0)
 OR EXISTS(SELECT FROM entries c JOIN revisions r ON r.entry=c.id AND r.rev=c.rev
 WHERE c.root=f.id AND NOT EXISTS(SELECT FROM removals WHERE entry=c.id) AND strpos(lower(r.body),x.term)>0))
AND (x.cursor_id=0 OR (CASE WHEN x.top THEN f.points ELSE 0 END,f.id)<(:cursorScore::int,x.cursor_id))
ORDER BY CASE WHEN x.top THEN f.points ELSE 0 END DESC,f.id DESC LIMIT :size::int
