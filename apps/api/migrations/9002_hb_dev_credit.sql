-- hb-dev only: LDC 红包 pay through the mock Credit (apps/credit).
UPDATE platform_controls SET version=version+1,allow_real_open=1,allow_real_claim=1,allow_real_send=1 WHERE id='global';
