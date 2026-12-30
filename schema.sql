CREATE TABLE IF NOT EXISTS workspaces (
 id uuid PRIMARY KEY, key_hash text UNIQUE NOT NULL, demo boolean NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS endpoints (
 id uuid PRIMARY KEY, workspace uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
 name text NOT NULL, url text NOT NULL, secret text NOT NULL,
 previous text, previous_until timestamptz, limit_attempts int NOT NULL CHECK(limit_attempts BETWEEN 1 AND 8),
 failures int NOT NULL DEFAULT 0, next_slot timestamptz NOT NULL DEFAULT now(),
 open_until timestamptz, healthy boolean NOT NULL DEFAULT true, active boolean NOT NULL DEFAULT true,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace,url), UNIQUE(workspace,id)
);
CREATE TABLE IF NOT EXISTS events (
 id uuid PRIMARY KEY, workspace uuid NOT NULL REFERENCES workspaces ON DELETE CASCADE,
 request_key text NOT NULL, digest text NOT NULL, body text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(workspace,request_key), UNIQUE(workspace,id)
);
CREATE TABLE IF NOT EXISTS deliveries (
 id uuid PRIMARY KEY, workspace uuid NOT NULL, event_id uuid NOT NULL, endpoint_id uuid NOT NULL,
 state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','retrying','delivered','dead')),
 due timestamptz NOT NULL DEFAULT now(), lease uuid, count int NOT NULL DEFAULT 0,
 cycle int NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY (workspace,event_id) REFERENCES events(workspace,id) ON DELETE CASCADE,
 FOREIGN KEY (workspace,endpoint_id) REFERENCES endpoints(workspace,id) ON DELETE CASCADE,
 UNIQUE (event_id,endpoint_id)
);
CREATE INDEX IF NOT EXISTS job_schedule ON deliveries(due) WHERE state IN ('queued','running','retrying');
CREATE INDEX IF NOT EXISTS inbox ON deliveries(workspace,updated_at DESC);
CREATE TABLE IF NOT EXISTS attempts (
 delivery uuid NOT NULL REFERENCES deliveries ON DELETE CASCADE,
 cycle int NOT NULL, number int NOT NULL, status int, outcome text NOT NULL, elapsed_ms integer,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(delivery,cycle,number)
);
