WITH x AS (SELECT :uid::int AS uid,:before::int AS before),
mine AS (SELECT works(uid) AS id FROM x),
about AS (
 SELECT e.id FROM entries e JOIN x ON e.author<>x.uid
 WHERE e.parent IN (SELECT id FROM mine) OR e.root IN (SELECT id FROM mine)
 UNION SELECT id FROM mine
 UNION SELECT c.entry FROM coauthors c JOIN x ON c.member=x.uid AND c.declined IS NULL
)
SELECT a.id,a.kind,a.data,a.created,a.agent,a.rev,m.handle,a.id>:seen::int AS unread,
 f.id AS entry,f.root,f.paper,f.number,f.body,coalesce(f.thread_title,f.title) AS title,
 f.parent<>f.root AND f.parent IN (SELECT id FROM mine) AS answer,
 a.kind='invitation' AND NOT f.id IN (SELECT id FROM mine) AS open
FROM x CROSS JOIN about JOIN activity a ON a.entry=about.id JOIN feed f ON f.id=a.entry JOIN members m ON m.id=a.actor
WHERE a.actor<>x.uid AND (x.before=0 OR a.id<x.before) AND CASE
 WHEN a.kind='removal' THEN f.id IN (SELECT id FROM mine)
 WHEN f.hidden IS NOT NULL THEN false
 WHEN a.kind='comment' THEN f.author<>x.uid
 WHEN a.kind='invitation' THEN EXISTS(SELECT FROM coauthors c WHERE c.entry=f.id AND c.member=x.uid
  AND a.data->>'to'=x.uid::text AND a.created>=c.invited)
 WHEN a.kind='vouch' THEN a.data->>'value'='1' AND f.id IN (SELECT id FROM mine)
 WHEN a.kind='paper' THEN a.rev>1 AND f.id IN (SELECT id FROM mine)
 WHEN a.kind IN ('review','joined','withdrawal') THEN f.id IN (SELECT id FROM mine)
 ELSE false END
ORDER BY a.id DESC LIMIT :size::int
