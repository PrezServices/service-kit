CREATE TABLE "effects" (
	"source" text NOT NULL,
	"event_id" text NOT NULL,
	"effect" text NOT NULL,
	"target" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" text NOT NULL,
	"created_at" text NOT NULL,
	CONSTRAINT "effects_source_event_id_effect_pk" PRIMARY KEY("source","event_id","effect")
);
--> statement-breakpoint
CREATE INDEX "effects_due" ON "effects" USING btree ("next_attempt_at") WHERE "effects"."status" not in ('sent', 'dead');