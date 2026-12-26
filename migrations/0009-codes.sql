-- People sign in with a link or a code sent to their email, so no password is kept.
DELETE FROM account WHERE "providerId"='credential';
