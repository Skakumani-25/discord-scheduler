-- CreateEnum
CREATE TYPE "BlockKind" AS ENUM ('AVAILABLE', 'BUSY');

-- AlterTable
ALTER TABLE "AvailabilityBlock" ADD COLUMN     "kind" "BlockKind" NOT NULL DEFAULT 'AVAILABLE',
ADD COLUMN     "seriesId" TEXT,
ADD COLUMN     "seriesIndex" INTEGER;

-- CreateIndex
CREATE INDEX "AvailabilityBlock_seriesId_idx" ON "AvailabilityBlock"("seriesId");
