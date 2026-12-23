-- An author can say that nobody should rely on an edition any more, and why. It stays readable. The notice is for that edition,
-- so publishing a corrected one leaves it behind.
CREATE TABLE withdrawals (
 entry int NOT NULL REFERENCES entries, rev int NOT NULL, reason text NOT NULL, created timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(entry,rev)
);
CREATE OR REPLACE VIEW feed AS
 SELECT e.id,e.author,e.agent,e.parent,e.root,e.rev,e.created,e.points,e.backers,e.replies,e.edition,
 e.kind,e.start,e.stop,CASE WHEN x.entry IS NULL THEN e.quote END AS quote,
 CASE WHEN x.entry IS NULL THEN e.evidence END AS evidence,
 CASE WHEN x.entry IS NULL THEN r.title ELSE '' END AS title,CASE WHEN x.entry IS NULL THEN r.body ELSE '' END AS body,
 x.reason AS removed,coalesce(x.created,tx.created) AS hidden,
 u.handle,u.name,u.reputation,
 coalesce(d.result,0) AS result,CASE WHEN d.result<>0 THEN d.reason END AS reason,
 v.paper,v.number,v.manifest::jsonb->>'byline' AS byline,f.filename AS plot,f.position AS plot_idx,
 tr.title AS thread_title,pu.handle AS replying_to,
 coalesce((SELECT boards FROM listed WHERE entry=coalesce(e.root,e.id)),'[]') AS boards,
 CASE WHEN x.entry IS NULL THEN w.reason END AS withdrawn,w.created AS withdrew
 FROM entries e JOIN revisions r ON r.entry=e.id AND r.rev=e.rev
 JOIN members u ON u.id=e.author
 JOIN editions v ON v.id=e.edition
 LEFT JOIN decisions d ON d.entry=e.id AND d.rev=e.rev
 LEFT JOIN withdrawals w ON w.entry=e.id AND w.rev=e.rev
 LEFT JOIN plots f ON f.edition=e.edition AND e.root IS NULL
 LEFT JOIN removals x ON x.entry=e.id LEFT JOIN removals tx ON tx.entry=e.root
 LEFT JOIN entries t ON t.id=e.root LEFT JOIN revisions tr ON tr.entry=t.id AND tr.rev=t.rev
 LEFT JOIN entries p ON p.id=e.parent LEFT JOIN members pu ON pu.id=p.author;
