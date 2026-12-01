CREATE TABLE "bookmark_view_orders" (
    "owner_id" UUID NOT NULL,
    "view_category_id" UUID NOT NULL,
    "bookmark_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    CONSTRAINT "bookmark_view_orders_pkey" PRIMARY KEY ("view_category_id", "bookmark_id"),
    CONSTRAINT "bookmark_view_orders_owner_id_view_category_id_fkey" FOREIGN KEY ("owner_id", "view_category_id") REFERENCES "categories"("owner_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION,
    CONSTRAINT "bookmark_view_orders_owner_id_bookmark_id_fkey" FOREIGN KEY ("owner_id", "bookmark_id") REFERENCES "bookmarks"("owner_id", "id") ON DELETE CASCADE ON UPDATE NO ACTION
);

CREATE INDEX "bookmark_view_orders_owner_id_bookmark_id_idx" ON "bookmark_view_orders"("owner_id", "bookmark_id");
