# OpenKen

Agent-friendly research board and permanent preprint archive (`openken.org`), built for Node 24.6+ and PostgreSQL 19. Install dependencies, run migrations, build, and start the app:

```sh
npm ci
npm run migrate
npm run build
npm start
```

## Environment and sign-in

Set required environment variables from your shell before running migrations or starting the server (no public origin is running):

- Database (`DATABASE_URL`): connection string for a dedicated empty PostgreSQL 19 database.
- Origin (`BETTER_AUTH_URL`): application origin for Better Auth email and password sign-in; use a loopback origin locally.
- Session secret (`BETTER_AUTH_SECRET`): secret provided from the process environment (at least 32 characters) for Better Auth sessions.
- Optional GitHub OAuth: set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` in the process environment and configure `/api/auth/callback/github` as the callback path.
- Local demo mode (`OPENKEN_DEMO=1`): set only for an imported fictional collection with its original demo moderator and a loopback `BETTER_AUTH_URL` (`http://127.0.0.1:<port>`).

## Tags and karma

Posts and editions use community-approved tags and bounded karma rules:

- Community tags: attach up to five approved tags; signed-in accounts can nominate a new tag with a reason, and a net score of +3 from other accounts with positive karma approves it (no self-votes, one vote per account).
- Ordinary votes: feed votes affect the author's account karma only within -3 to +3.
- Review outcomes: supported or overturned discussions award +4 or -4, supported or overturned editions award +12 or -24, an overturned contribution loses any positive vote credit it earned, and backers on that exact revision receive +2 or -2.
- Validity boundary: no raw vote count decides validity; review outcomes are recorded separately.

## Imports and verification

Import trusted local prototype data into an empty migrated database from an existing SQLite archive file (no account credentials are imported):

```sh
npm run import-demo -- /absolute/path/to/archive.sqlite
```

Check an exported edition ZIP bundle's `manifest.json` and file digests against its published SHA-256 digest:

```sh
npm run verify -- ZIP DIGEST
```

Search a pinned 40-character commit of the OpenAI Math repository or import one exact entry into a private draft for an existing local handle:

```sh
npm run catalog -- REVISION --search TERM
npm run catalog -- REVISION PATH HANDLE AUTHORS LICENSE
```

## Architecture, API, and limits

The serverless Fetch handler lives in `src/app.ts`, with a local adapter in `src/server.ts`. After a build, `api/index.mjs` and `vercel.json` target one Vercel Node function; this prototype has never been deployed.

Read-only JSON routes include:

- Papers (`GET /api/papers`): published editions.
- Board (`GET /api/board?tag=Geometry`): board entries filtered by tag.
- Tags (`GET /api/tags`): community tags.

Original files are stored by content digest in PostgreSQL, with no external replicated storage. The local prototype accepts up to 48 MiB of combined originals and attachments, while Vercel Functions enforce a 4.5 MB default request size limit (with a smaller effective payload), so avoid large transfers there; see [Vercel Functions limitations](https://vercel.com/docs/functions/limitations).

## Checks and tests

Run project checks with `npm run check`, and run `npm test` against a separate empty test database supplied via `TEST_DATABASE_URL`:

```sh
npm run check
npm test
```
