CREATE TYPE "public"."member_role" AS ENUM('member', 'admin');--> statement-breakpoint
ALTER TABLE "rooms" RENAME COLUMN "created_by" TO "owner_id";--> statement-breakpoint
ALTER TABLE "rooms" DROP CONSTRAINT "rooms_created_by_users_id_fk";
--> statement-breakpoint
ALTER TABLE "room_members" ADD COLUMN "role" "member_role" DEFAULT 'member' NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "description" varchar(200);--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;