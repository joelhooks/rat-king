CREATE TABLE work_workspace_events (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  event_json TEXT NOT NULL CHECK (json_valid(event_json)),
  UNIQUE (stream, seq)
);
CREATE INDEX work_workspace_by_id ON work_workspace_events (workspace_id, seq);
CREATE TRIGGER work_workspace_replay_consistent BEFORE INSERT ON work_workspace_events
WHEN EXISTS (SELECT 1 FROM work_workspace_events WHERE id = NEW.id AND event_json != NEW.event_json)
BEGIN
  SELECT RAISE(ABORT, 'Divergent work workspace replay at the same stream:seq');
END;

CREATE TABLE work_pr_events (
  id TEXT PRIMARY KEY NOT NULL,
  pr_id TEXT NOT NULL,
  stream TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  event_json TEXT NOT NULL CHECK (json_valid(event_json)),
  UNIQUE (stream, seq)
);
CREATE INDEX work_pr_by_id ON work_pr_events (pr_id, seq);
CREATE TRIGGER work_pr_replay_consistent BEFORE INSERT ON work_pr_events
WHEN EXISTS (SELECT 1 FROM work_pr_events WHERE id = NEW.id AND event_json != NEW.event_json)
BEGIN
  SELECT RAISE(ABORT, 'Divergent work pr replay at the same stream:seq');
END;
