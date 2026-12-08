CREATE TABLE `issue_tasks` (
	`issue_id` text NOT NULL,
	`task_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`issue_id`, `task_id`)
);
--> statement-breakpoint
CREATE INDEX `issue_tasks_task` ON `issue_tasks` (`task_id`);