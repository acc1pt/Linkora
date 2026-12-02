CREATE TABLE "webdav_settings" (
    "id" VARCHAR(20) NOT NULL DEFAULT 'primary',
    "directory_url" VARCHAR(2048) NOT NULL,
    "username" VARCHAR(254) NOT NULL,
    "password_ciphertext" TEXT NOT NULL,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "webdav_settings_pkey" PRIMARY KEY ("id")
);
