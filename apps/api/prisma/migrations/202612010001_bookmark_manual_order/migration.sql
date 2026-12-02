BEGIN;

ALTER TABLE "bookmarks" ADD COLUMN "sort_order" INTEGER NOT NULL DEFAULT 0;

-- Preserve the oldest-first order independently for each category, including uncategorized bookmarks.
WITH ranked AS (
    SELECT "id", (row_number() OVER (
        PARTITION BY "owner_id", "category_id" ORDER BY "created_at", "id"
    ) - 1)::integer AS "position"
    FROM "bookmarks"
)
UPDATE "bookmarks" AS b
SET "sort_order" = ranked."position"
FROM ranked WHERE b."id" = ranked."id";

CREATE INDEX "bookmarks_owner_id_category_id_sort_order_id_idx"
    ON "bookmarks"("owner_id", "category_id", "sort_order", "id");

COMMIT;
