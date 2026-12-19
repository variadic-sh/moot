SELECT id,paper,number,owner,manifest,digest,created FROM editions
WHERE paper=:paper::text AND number=:version::int LIMIT 1
