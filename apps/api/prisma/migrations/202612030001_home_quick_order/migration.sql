ALTER TABLE "user_preferences"
  ADD COLUMN "quick_order" UUID[] NOT NULL DEFAULT ARRAY[]::UUID[];
