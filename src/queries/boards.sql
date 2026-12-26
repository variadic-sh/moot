WITH viewer AS (SELECT :uid::int AS account)
SELECT b.id,b.slug,b.name,b.field,b.reason,b.opened,m.handle AS proposer,
 coalesce((SELECT sum(value) FROM ballots WHERE board=b.id),0)::int AS score,
 coalesce((SELECT value FROM ballots WHERE board=b.id AND account=v.account),0)::int AS ballot,
 b.records,
 EXISTS(SELECT FROM subscriptions s WHERE s.board=b.id AND s.account=v.account) AS following,
 (SELECT count(*)::int FROM listings l JOIN entries e ON e.id=l.entry WHERE l.board=b.id AND e.author IS NOT NULL AND NOT EXISTS(SELECT FROM removals x WHERE x.entry=l.entry)) AS papers
FROM viewer v CROSS JOIN boards b LEFT JOIN members m ON b.proposer=m.id
ORDER BY lower(b.name)
