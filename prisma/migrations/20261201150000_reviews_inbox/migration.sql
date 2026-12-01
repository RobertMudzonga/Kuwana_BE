
-- CreateTable
CREATE TABLE "market_reviews" (
    "id" TEXT NOT NULL,
    "shipment_id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "seller_id" TEXT NOT NULL,
    "store_rating" INTEGER NOT NULL,
    "driver_id" TEXT,
    "driver_rating" INTEGER,
    "comment" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "market_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_reviews" (
    "id" TEXT NOT NULL,
    "order_item_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "seller_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "is_hidden" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_reviews_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "market_reviews_shipment_id_key" ON "market_reviews"("shipment_id");

-- CreateIndex
CREATE INDEX "market_reviews_seller_id_created_at_idx" ON "market_reviews"("seller_id", "created_at");

-- CreateIndex
CREATE INDEX "market_reviews_driver_id_idx" ON "market_reviews"("driver_id");

-- CreateIndex
CREATE INDEX "market_reviews_order_id_idx" ON "market_reviews"("order_id");

-- CreateIndex
CREATE UNIQUE INDEX "product_reviews_order_item_id_key" ON "product_reviews"("order_item_id");

-- CreateIndex
CREATE INDEX "product_reviews_product_id_is_hidden_created_at_idx" ON "product_reviews"("product_id", "is_hidden", "created_at");

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_idx" ON "notifications"("user_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "notifications_user_id_read_at_idx" ON "notifications"("user_id", "read_at");


-- Ratings are 1–5 stars
ALTER TABLE "market_reviews" ADD CONSTRAINT "market_reviews_store_rating_check" CHECK ("store_rating" BETWEEN 1 AND 5);
ALTER TABLE "market_reviews" ADD CONSTRAINT "market_reviews_driver_rating_check" CHECK ("driver_rating" IS NULL OR "driver_rating" BETWEEN 1 AND 5);
ALTER TABLE "product_reviews" ADD CONSTRAINT "product_reviews_rating_check" CHECK ("rating" BETWEEN 1 AND 5);
