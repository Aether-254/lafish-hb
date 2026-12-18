-- hb-dev only (a public test site): what the faucet (src/dev/faucet.ts) needs.
CREATE TABLE `dev_faucet` (
	`user_id` text NOT NULL REFERENCES `users`(`id`),
	`kind` text NOT NULL,
	`day` text NOT NULL,
	`count` integer NOT NULL,
	PRIMARY KEY(`user_id`, `kind`, `day`)
);--> statement-breakpoint
-- PLUS can be left again here, to try the site without it.
DROP TRIGGER balance_members_permanent;--> statement-breakpoint
UPDATE balance_settings SET version=version+1,hongbao_enabled=1,transfer_enabled=1,page_enabled=1 WHERE id='global';--> statement-breakpoint
UPDATE points_settings SET version=version+1,enabled=1 WHERE id='global';
