CREATE TYPE "public"."room_type" AS ENUM('group', 'direct');--> statement-breakpoint
CREATE TABLE "room_members" (
	"room_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "room_members_room_id_user_id_pk" PRIMARY KEY("room_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "rooms" ALTER COLUMN "name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "type" "room_type" DEFAULT 'group' NOT NULL;--> statement-breakpoint
ALTER TABLE "rooms" ADD COLUMN "dm_key" varchar(73);--> statement-breakpoint
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_members" ADD CONSTRAINT "room_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "room_members_user_id_idx" ON "room_members" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_dm_key_unique" UNIQUE("dm_key");--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_type_fields_chk" CHECK (("rooms"."type" = 'group' AND "rooms"."name" IS NOT NULL AND "rooms"."dm_key" IS NULL)
       OR ("rooms"."type" = 'direct' AND "rooms"."dm_key" IS NOT NULL AND "rooms"."name" IS NULL));