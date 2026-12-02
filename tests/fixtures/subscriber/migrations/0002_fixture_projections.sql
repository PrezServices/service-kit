CREATE TABLE `items` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`deleted` integer NOT NULL,
	`name` text,
	`state` text
);
--> statement-breakpoint
CREATE TABLE `people` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`deleted` integer NOT NULL,
	`name` text,
	`email` text
);
