-- Store all roles selected for a member while keeping `role` as the primary workspace.
ALTER TABLE "User" ADD COLUMN "roles" "Role"[] NOT NULL DEFAULT ARRAY[]::"Role"[];
UPDATE "User" SET "roles" = ARRAY["role"]::"Role"[];
