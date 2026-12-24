CREATE TABLE "pmc_reel_views" (
    "reel_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pmc_reel_views_pkey" PRIMARY KEY ("reel_id", "user_id")
);

CREATE INDEX "pmc_reel_views_user_id_idx" ON "pmc_reel_views"("user_id");

ALTER TABLE "pmc_reel_views"
ADD CONSTRAINT "pmc_reel_views_reel_id_fkey"
FOREIGN KEY ("reel_id") REFERENCES "pmc_reels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "pmc_reel_views"
ADD CONSTRAINT "pmc_reel_views_user_id_fkey"
FOREIGN KEY ("user_id") REFERENCES "pmc_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
