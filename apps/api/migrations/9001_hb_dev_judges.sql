-- hb-dev only: 代码判定 and 联网 are on, for the judges built into apps/judges.
UPDATE judge_settings SET version=version+1,enabled=1,network_enabled=1,daily_open_limit=30,daily_open_limit_plus=30,
	daily_deploy_limit=20,daily_deploy_limit_plus=20 WHERE id='global';
