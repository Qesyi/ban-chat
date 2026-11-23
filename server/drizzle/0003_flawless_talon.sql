ALTER TABLE "rooms" DROP CONSTRAINT "rooms_name_unique";--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "is_system" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "rooms_system_name_unique" ON "rooms" USING btree ("name") WHERE "rooms"."is_system";--> statement-breakpoint
UPDATE "rooms" SET "is_system" = true WHERE "name" = 'general' AND "type" = 'group';
