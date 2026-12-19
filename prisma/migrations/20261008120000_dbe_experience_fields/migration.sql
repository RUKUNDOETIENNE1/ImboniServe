-- Digital Business Experience: additive BusinessProfile fields
-- Uses IF NOT EXISTS so the statement is also safe on databases where the
-- columns already exist (e.g. production, which received them via db push).
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "experienceEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BusinessProfile" ADD COLUMN IF NOT EXISTS "experienceConfig" JSONB;
