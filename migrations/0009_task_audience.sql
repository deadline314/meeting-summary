CREATE TABLE `task_audience` (
	`task_id` text NOT NULL,
	`kind` text NOT NULL,
	`target_id` text NOT NULL,
	PRIMARY KEY(`task_id`, `kind`, `target_id`)
);
--> statement-breakpoint
ALTER TABLE `tasks` ADD `audience` text DEFAULT 'all' NOT NULL;