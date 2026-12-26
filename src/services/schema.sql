CREATE TABLE items (id int PRIMARY KEY, body text NOT NULL);
INSERT INTO items SELECT g, 'item ' || g FROM generate_series(0, 1999) g;
CREATE TABLE jobs (
  id          bigserial PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz,              -- NULL: must run however late
  state       text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'done', 'expired')),
  finished_at timestamptz
);
CREATE INDEX jobs_queued ON jobs (id) WHERE state = 'queued';
