-- Cuenta publicitaria de Meta del anuncio del que vino el lead (sin "act_").
-- KW pauta desde dos cuentas, una por equipo: la cuenta decide el equipo.
ALTER TABLE leads ADD COLUMN ad_account_id TEXT;
