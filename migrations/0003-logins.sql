-- A sign-in started by the openken command, until someone answers it on the site. The device code is kept hashed.
CREATE TABLE logins (
 device text PRIMARY KEY, code text UNIQUE NOT NULL, name text NOT NULL, expires timestamptz NOT NULL,
 account int REFERENCES members, permissions text[], days text, denied boolean NOT NULL DEFAULT false
);
-- How often something was done, by whom, until when it counts. Losing it in a crash costs nothing.
CREATE UNLOGGED TABLE rates (key text PRIMARY KEY, used int NOT NULL, until timestamptz NOT NULL);
