-- AlterTable
ALTER TABLE "findings" ADD COLUMN     "merged_fingerprints" TEXT[] DEFAULT ARRAY[]::TEXT[];
