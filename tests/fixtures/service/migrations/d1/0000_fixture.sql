CREATE TABLE `api_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`secret_hash` text NOT NULL,
	`created_at` text NOT NULL,
	`revoked_at` text
);
--> statement-breakpoint
CREATE TABLE `dead_letters` (
	`source` text NOT NULL,
	`event_id` text NOT NULL,
	`recorded_at` text NOT NULL,
	PRIMARY KEY(`source`, `event_id`)
);
--> statement-breakpoint
CREATE TABLE `deliveries` (
	`event_id` text NOT NULL,
	`subscriber` text NOT NULL,
	`status` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` text NOT NULL,
	`event_pos` integer NOT NULL,
	`version` integer NOT NULL,
	PRIMARY KEY(`event_id`, `version`, `subscriber`)
);
--> statement-breakpoint
CREATE INDEX `deliveries_pending` ON `deliveries` (`subscriber`,`event_pos`) WHERE "deliveries"."status" <> 'sent';--> statement-breakpoint
CREATE TABLE `inbox` (
	`source` text NOT NULL,
	`event_id` text NOT NULL,
	`attempt` text NOT NULL,
	`claimed_at` text NOT NULL,
	PRIMARY KEY(`source`, `event_id`)
);
--> statement-breakpoint
CREATE TABLE `outbox` (
	`pos` integer PRIMARY KEY NOT NULL,
	`id` text NOT NULL,
	`type` text NOT NULL,
	`version` integer NOT NULL,
	`occurred_at` text NOT NULL,
	`subject_type` text NOT NULL,
	`subject_id` text NOT NULL,
	`subject_seq` integer NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_id_version_unique` ON `outbox` (`id`,`version`);--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_subject_unique` ON `outbox` (`subject_type`,`subject_id`,`subject_seq`,`version`);--> statement-breakpoint
CREATE TABLE `pruned_through` (
	`id` integer PRIMARY KEY NOT NULL,
	`pos` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `webhook_claims` (
	`source` text NOT NULL,
	`event_id` text NOT NULL,
	`result_id` text NOT NULL,
	`claimed_at` text NOT NULL,
	PRIMARY KEY(`source`, `event_id`)
);
--> statement-breakpoint
CREATE TABLE `webhook_log` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`received_at` text NOT NULL,
	`signature_ok` integer NOT NULL,
	`body` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`state` text NOT NULL,
	`seq` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
