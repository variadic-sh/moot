SELECT e.id,e.paper,e.number,e.owner,e.manifest,e.digest,e.created,x.created AS removed,x.reason
FROM editions e LEFT JOIN entries t ON t.paper=e.paper LEFT JOIN removals x ON x.entry=t.id
WHERE e.paper=:paper::text AND e.number=:version::int LIMIT 1
