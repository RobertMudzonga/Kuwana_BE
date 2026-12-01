-- CreateEnum
CREATE TYPE "AdminScope" AS ENUM ('OPS', 'FINANCE', 'MODERATION', 'CONFIG', 'SUPPORT');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_ACTION';
ALTER TYPE "AuditAction" ADD VALUE 'ADMIN_TEAM_UPDATED';
ALTER TYPE "AuditAction" ADD VALUE 'EMERGENCY_CONTACT_UPDATED';

-- DropIndex

-- AlterTable
ALTER TABLE "emergency_contacts" ADD COLUMN     "verified_at" TIMESTAMP(3),
ADD COLUMN     "verified_by" TEXT;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "admin_scopes" "AdminScope"[] DEFAULT ARRAY[]::"AdminScope"[];


-- Audit log is append-only. Deleting or editing entries needs the maintenance switch
-- (SELECT set_config('kuwana.ledger_maintenance','on', true) inside a transaction).
-- Removing a deleted actor (actor_id -> NULL, from the foreign key) is still allowed.
CREATE OR REPLACE FUNCTION audit_logs_append_only() RETURNS trigger AS $$
BEGIN
  IF current_setting('kuwana.ledger_maintenance', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.actor_id IS NULL
     AND NEW.action = OLD.action AND NEW.target_type IS NOT DISTINCT FROM OLD.target_type
     AND NEW.target_id IS NOT DISTINCT FROM OLD.target_id AND NEW.metadata::text IS NOT DISTINCT FROM OLD.metadata::text
     AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_append_only();
