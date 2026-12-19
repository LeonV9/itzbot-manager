ALTER TABLE bot_configs ADD COLUMN node_version integer;          -- NULL = automatic (from package.json engines.node)
ALTER TABLE bot_configs ADD COLUMN project_dir text NOT NULL DEFAULT '';  -- folder (relative to src/) that contains package.json
