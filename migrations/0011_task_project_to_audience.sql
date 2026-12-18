-- A task's project used to be a separate restriction the website never showed (only the MCP set it).
-- It becomes one of the task's assignees, so the "指派對象" setting is the only rule (MS-71).
INSERT OR IGNORE INTO `task_audience` (`task_id`, `kind`, `target_id`) SELECT `id`, 'project', `project_id` FROM `tasks` WHERE `project_id` IN (SELECT `id` FROM `projects`) AND `audience` = 'all';
--> statement-breakpoint
UPDATE `tasks` SET `audience` = 'assigned' WHERE `project_id` IN (SELECT `id` FROM `projects`) AND `audience` = 'all';
--> statement-breakpoint
UPDATE `tasks` SET `project_id` = NULL WHERE `project_id` IS NOT NULL;
