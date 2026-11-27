ALTER TABLE "messages" ADD COLUMN "client_id" varchar(64);--> statement-breakpoint
CREATE UNIQUE INDEX "messages_user_client_id_unique" ON "messages" USING btree ("user_id","client_id");