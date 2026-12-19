WITH viewer AS (SELECT :uid::int AS account)
SELECT t.id,t.name,t.reason,t.approved,m.handle AS proposer,
 coalesce(sum(b.value),0)::int AS score,
 coalesce(max(b.value) FILTER (WHERE b.account=(SELECT account FROM viewer)),0)::int AS ballot,
 EXISTS(SELECT FROM subscriptions s WHERE s.tag=t.id AND s.account=(SELECT account FROM viewer)) AS following,
 (SELECT count(*)::int FROM entry_tags x JOIN entries e ON x.entry=e.id WHERE x.tag=t.id AND e.current) AS uses
FROM tags t LEFT JOIN members m ON t.proposer=m.id LEFT JOIN ballots b ON b.tag=t.id
GROUP BY t.id,m.handle ORDER BY t.approved IS NULL DESC,uses DESC,t.name
