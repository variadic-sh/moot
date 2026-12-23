WITH x AS (SELECT :uid::int AS uid,:before::int AS before),
mine AS (SELECT e.id FROM entries e JOIN x ON e.author=x.uid),
about AS (
 SELECT e.id FROM entries e JOIN x ON e.author<>x.uid
 WHERE e.parent IN (SELECT id FROM mine) OR e.root IN (SELECT id FROM mine)
 UNION SELECT id FROM mine
)
SELECT a.id,a.kind,a.data,a.created,a.agent,m.handle,a.id>:seen::int AS unread,
 f.id AS entry,f.root,f.paper,f.number,f.body,coalesce(f.thread_title,f.title) AS title,
 f.parent<>f.root AND f.parent IN (SELECT id FROM mine) AS answer
FROM x CROSS JOIN about JOIN activity a ON a.entry=about.id JOIN feed f ON f.id=a.entry JOIN members m ON m.id=a.actor
WHERE a.actor<>x.uid AND (x.before=0 OR a.id<x.before) AND CASE a.kind
 WHEN 'comment' THEN f.author<>x.uid AND f.hidden IS NULL
 WHEN 'review' THEN f.author=x.uid AND f.hidden IS NULL
 WHEN 'vouch' THEN f.author=x.uid AND f.hidden IS NULL AND a.data->>'value'='1'
 WHEN 'removal' THEN f.author=x.uid ELSE false END
ORDER BY a.id DESC LIMIT :size::int
