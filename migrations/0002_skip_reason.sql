-- Track why a sweepstakes was skipped ('not_interested', 'wrong_group', 'broken').
ALTER TABLE sweeps ADD COLUMN skip_reason TEXT;
