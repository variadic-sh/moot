# Contributing

To set up OpenKen, with Node 24.6 or later and PostgreSQL 19:

```sh
createdb openken
createdb openken_test
npm ci
npm --prefix client ci
export DATABASE_URL=postgresql://localhost/openken
export BETTER_AUTH_URL=http://127.0.0.1:7342
export BETTER_AUTH_SECRET=$(openssl rand -hex 32)
npm run migrate
npm start
```

It is at `http://127.0.0.1:7342`. Anything it would email, it prints in the terminal.

## Check your change

CI runs these on every pull request:

```sh
npm run format
npm run check
TEST_DATABASE_URL=postgresql://localhost/openken_test npm test
TEST_DATABASE_URL=postgresql://localhost/openken_test npm run test:client
```

The types of the SQL come from the database in `DATABASE_URL`, so migrate it before `npm run check`. One test copies a database and restores it, which needs `pg_dump` 19 on the PATH.

## Send it

Open a pull request for a bug fix. For a feature, open an issue first, so that nobody builds something we can't take.

## Where things are

- `src`: the server. `app.ts` puts the routes together, and `queries` has the longer SQL.
- `templates` and `static`: the pages. There is no client framework and no build step for them.
- `client`: the `openken` command and its MCP server.
- `migrations`: the schema, one numbered file at a time. To change it, add a file.
- `tests`: they go through the site's own routes, against a real database.
- `edge` and `infra`: what production runs on Cloudflare and Railway.
