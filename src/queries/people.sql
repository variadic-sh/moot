WITH x AS (SELECT :days::int AS days,:board::int AS board,:uid::int AS viewer),
earned AS (
 SELECT k.account AS id,sum(k.delta)::int AS earned FROM x CROSS JOIN reputation_log k JOIN activity a ON a.id=k.event JOIN entries e ON e.id=a.entry
 WHERE (x.days=0 OR a.created>now()-make_interval(days=>x.days))
 AND (x.board=0 OR EXISTS(SELECT FROM listings l WHERE l.board=x.board AND l.entry=coalesce(e.root,e.id)))
 GROUP BY k.account HAVING sum(k.delta)>0
)
SELECT m.id,m.handle,m.name,m.orcid,m.moderator,m.reputation,n.earned,
 (SELECT count(*)::int FROM follows WHERE followed=m.id) AS followers,
 EXISTS(SELECT FROM follows WHERE followed=m.id AND follower=x.viewer) AS following
FROM x CROSS JOIN earned n JOIN members m USING(id) WHERE m.handle!~'^closed-\d+$' AND barred(m.id) IS NULL
ORDER BY n.earned DESC,m.reputation DESC,m.id LIMIT :size::int OFFSET :skip::int
