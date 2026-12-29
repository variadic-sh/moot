WITH x AS (SELECT :uid::int AS viewer)
SELECT p.paper,f.id,f.author,f.agent,f.handle,f.rev,f.number,f.byline,f.plot,f.plot_idx,f.edition,f.reason,f.withdrawn,f.withdrew,
 f.removed,f.hidden, NULL::int AS root,coalesce(f.result,0) AS result,coalesce(o.title,f.title) AS title,coalesce(o.abstract,f.body) AS body,
 coalesce(o.created,f.created) AS created,o.authors,o.venue,o.doi,o.license,o.link,o.pdf,o.proof,
 coalesce(f.points,0) AS points,coalesce(f.replies,0) AS replies,coalesce(f.backers,0) AS backers,
 coalesce(f.boards,(SELECT jsonb_agg(jsonb_build_object('slug',b.slug,'name',b.name) ORDER BY n.at)
  FROM unnest(o.boards) WITH ORDINALITY AS n(id,at) JOIN boards b USING(id)),'[]') AS boards,
 (SELECT jsonb_agg(jsonb_build_object('site',site,'id',id,'points',points,'comments',comments,'created',created)
  ORDER BY points+comments DESC,id) FROM mentions WHERE paper=p.paper) AS threads,
 wrote(f.id,x.viewer) AS mine,coalesce(a.vote,0) AS vote,coalesce(a.vouch,0) AS vouched
FROM x CROSS JOIN unnest(:papers::text[]) WITH ORDINALITY AS p(paper,at)
LEFT JOIN entries e ON e.paper=p.paper LEFT JOIN feed f ON f.id=e.id
-- What was removed says nothing, wherever it came from.
LEFT JOIN records o ON o.paper=p.paper AND f.hidden IS NULL
LEFT JOIN reactions a ON a.entry=f.id AND a.rev=f.rev AND a.actor=x.viewer
ORDER BY p.at
