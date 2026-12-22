-- T2.9: commit_checks.repo is stored in lowercase (GitHub names are case-insensitive), so a PR's CI
-- matches whatever spelling the PR or the project uses. When the same check is stored under several
-- spellings, keep the most recently updated one.
DELETE FROM "commit_checks" c
USING "commit_checks" d
WHERE lower(c."repo") = lower(d."repo")
  AND c."sha" = d."sha"
  AND c."key" = d."key"
  AND c."repo" <> d."repo"
  AND (d."updated_at" > c."updated_at" OR (d."updated_at" = c."updated_at" AND d."repo" < c."repo"));
--> statement-breakpoint
UPDATE "commit_checks" SET "repo" = lower("repo") WHERE "repo" <> lower("repo");
