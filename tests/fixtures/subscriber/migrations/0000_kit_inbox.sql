CREATE TABLE `inbox` (
	`source` text NOT NULL,
	`event_id` text NOT NULL,
	`attempt` text NOT NULL,
	`claimed_at` text NOT NULL,
	PRIMARY KEY(`source`, `event_id`)
);
