-- Additive only: no existing table is rewritten. Generated SQL that rebuilt
-- bulk_fundamentals (old key drift, unrelated here) was removed by hand.
CREATE TABLE `scoreboard_horizons` (
	`list_id` integer NOT NULL,
	`horizon` integer NOT NULL,
	`target_date` text NOT NULL,
	`spy_bp` integer NOT NULL,
	`cursor_rank` integer DEFAULT 0 NOT NULL,
	`retry_after` integer DEFAULT 0 NOT NULL,
	`summary` text,
	PRIMARY KEY(`list_id`, `horizon`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `scoreboard_lists` (
	`id` integer PRIMARY KEY NOT NULL,
	`market_date` text NOT NULL,
	`published_at` text NOT NULL,
	`run_id` text NOT NULL,
	`revision` integer NOT NULL,
	`rubric_hash` text NOT NULL,
	`total` integer NOT NULL,
	`rated` integer NOT NULL,
	`partial` integer NOT NULL,
	`insufficient` integer NOT NULL,
	`not_rated` integer NOT NULL,
	`entry_date` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scoreboard_lists_market_date_unique` ON `scoreboard_lists` (`market_date`);--> statement-breakpoint
CREATE TABLE `scoreboard_outcomes` (
	`list_id` integer NOT NULL,
	`horizon` integer NOT NULL,
	`rank` integer NOT NULL,
	`return_bp` integer,
	`reason` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`list_id`, `horizon`, `rank`)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE `scoreboard_rows` (
	`list_id` integer NOT NULL,
	`rank` integer NOT NULL,
	`symbol` text NOT NULL,
	`tier` integer NOT NULL,
	`score_x100` integer,
	`coverage_x10` integer,
	`close` real,
	`close_day` integer,
	PRIMARY KEY(`list_id`, `rank`)
) WITHOUT ROWID;
--> statement-breakpoint
ALTER TABLE `opportunity_rankings` ADD `rating_tier` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `opportunity_rankings` ADD `data_coverage` real;--> statement-breakpoint
ALTER TABLE `opportunity_rankings` ADD `card` text;--> statement-breakpoint
CREATE INDEX `opportunity_rank_tier_idx` ON `opportunity_rankings` (`run_id`,`rating_tier`,`rank_position`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_diag_created_at` ON `diag` (`created_at`);
--> statement-breakpoint
CREATE TRIGGER scoreboard_rows_no_update BEFORE UPDATE ON scoreboard_rows BEGIN SELECT RAISE(ABORT,'scoreboard records are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER scoreboard_rows_no_delete BEFORE DELETE ON scoreboard_rows BEGIN SELECT RAISE(ABORT,'scoreboard records are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER scoreboard_outcomes_no_update BEFORE UPDATE ON scoreboard_outcomes BEGIN SELECT RAISE(ABORT,'scoreboard records are append-only'); END;
--> statement-breakpoint
CREATE TRIGGER scoreboard_outcomes_no_delete BEFORE DELETE ON scoreboard_outcomes BEGIN SELECT RAISE(ABORT,'scoreboard records are append-only'); END;
