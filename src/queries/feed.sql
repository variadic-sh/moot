WITH filters AS (SELECT :uid::int AS viewer,:author::int AS owner,:tag::text AS tag,
 :top::boolean AS top,:cursorId::int AS cursor_id,lower(:q::text) AS term)
SELECT b.*,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM filters f CROSS JOIN board b LEFT JOIN reactions a ON a.entry=b.id AND a.rev=b.rev AND a.actor=f.viewer
WHERE (CASE WHEN f.owner>0 THEN b.author=f.owner ELSE b.root IS NULL AND b.current END)
AND (NOT :papers::boolean OR b.edition IS NOT NULL)
AND (f.tag='' OR EXISTS(SELECT FROM entry_tags et JOIN tags t ON et.tag=t.id
 WHERE et.entry=coalesce(b.root,b.id) AND lower(t.name)=lower(f.tag)))
AND (NOT :following::boolean OR EXISTS(SELECT FROM entry_tags et JOIN subscriptions s ON et.tag=s.tag
 WHERE et.entry=coalesce(b.root,b.id) AND s.account=f.viewer))
AND (f.term='' OR strpos(lower(concat_ws(' ',b.title,b.body,b.byline,b.handle,array_to_string(b.tags,' '))),f.term)>0
 OR EXISTS(SELECT FROM editions e WHERE e.id=b.edition AND strpos(lower(e.body),f.term)>0)
 OR EXISTS(SELECT FROM entries sub JOIN revisions r ON r.entry=sub.id AND r.rev=sub.rev
 WHERE sub.root=b.id AND strpos(lower(r.body),f.term)>0))
AND (f.cursor_id=0 OR (CASE WHEN f.top THEN b.points ELSE 0 END,b.id)<(:cursorScore::int,f.cursor_id))
ORDER BY CASE WHEN f.top THEN b.points ELSE 0 END DESC,b.id DESC LIMIT 26
