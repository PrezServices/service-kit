CREATE TABLE "read_versions" (
	"source" text NOT NULL,
	"type" text NOT NULL,
	"version" integer,
	"pending_version" integer,
	"pending_after" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "read_versions_source_type_pk" PRIMARY KEY("source","type")
);
