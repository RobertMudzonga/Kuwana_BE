-- CreateEnum
CREATE TYPE "WalletWithdrawalStatus" AS ENUM ('REQUESTED', 'PAID', 'REJECTED');

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE 'WALLET_WITHDRAWAL_UPDATED';


-- AlterTable
ALTER TABLE "market_reviews" ADD COLUMN     "is_hidden" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "product_favourites" (
    "user_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_favourites_pkey" PRIMARY KEY ("user_id","product_id")
);

-- CreateTable
CREATE TABLE "wallet_withdrawals" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "amount_usd" DECIMAL(12,2) NOT NULL,
    "method" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "status" "WalletWithdrawalStatus" NOT NULL DEFAULT 'REQUESTED',
    "external_ref" TEXT,
    "note" TEXT,
    "handled_by_id" TEXT,
    "handled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_withdrawals_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "product_favourites_user_id_created_at_idx" ON "product_favourites"("user_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "wallet_withdrawals_reference_key" ON "wallet_withdrawals"("reference");

-- CreateIndex
CREATE INDEX "wallet_withdrawals_status_created_at_idx" ON "wallet_withdrawals"("status", "created_at");

-- CreateIndex
CREATE INDEX "wallet_withdrawals_user_id_created_at_idx" ON "wallet_withdrawals"("user_id", "created_at");


ALTER TABLE "wallet_withdrawals" ADD CONSTRAINT "wallet_withdrawals_amount_check" CHECK ("amount_usd" > 0);
