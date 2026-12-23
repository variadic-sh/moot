WITH RECURSIVE tops AS (
 SELECT id FROM entries WHERE parent=:root::int AND id>:after::int ORDER BY id LIMIT :size::int
), thread AS (
 SELECT id,id AS top FROM tops
 UNION ALL SELECT e.id,t.top FROM entries e JOIN thread t ON e.parent=t.id
)
SELECT f.*,t.top,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM thread t JOIN feed f ON f.id=t.id
LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=:uid::int
ORDER BY t.top,f.id
