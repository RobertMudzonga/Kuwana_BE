-- DropIndex

-- AlterTable
ALTER TABLE "delivery_jobs" ADD COLUMN     "arrived_at_dropoff_at" TIMESTAMP(3),
ADD COLUMN     "arrived_at_store_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "driver_profiles" ADD COLUMN     "location_accuracy_m" DOUBLE PRECISION;

