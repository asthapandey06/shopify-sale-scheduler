-- CreateTable
CREATE TABLE "TrialUsage" (
    "shopHash" TEXT NOT NULL,
    "trialStartedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrialUsage_pkey" PRIMARY KEY ("shopHash")
);
