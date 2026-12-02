-- W13 (2026-12-02): Autopay middleware-complete wave.
ALTER TABLE autopay_debits ADD COLUMN tb_transfer_id varchar(64);
CREATE INDEX apd_tb_transfer_idx ON autopay_debits (tb_transfer_id) WHERE tb_transfer_id IS NOT NULL;
ALTER TYPE debit_status ADD VALUE IF NOT EXISTS 'deferred';
