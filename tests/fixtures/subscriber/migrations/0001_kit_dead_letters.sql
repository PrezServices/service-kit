CREATE TABLE `dead_letters` (
	`source` text NOT NULL,
	`event_id` text NOT NULL,
	`recorded_at` text NOT NULL,
	PRIMARY KEY(`source`, `event_id`)
);
