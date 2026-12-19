ALTER TABLE bot_configs ADD COLUMN runtime text NOT NULL DEFAULT 'node' CHECK (runtime IN ('node','python'));
ALTER TABLE bot_configs ADD COLUMN python_version text;        -- NULL = automatic (runtime.txt / .python-version / requires-python)
ALTER TABLE bot_configs ADD COLUMN detected_version text;      -- last resolved runtime version, e.g. '22' or '3.12'
