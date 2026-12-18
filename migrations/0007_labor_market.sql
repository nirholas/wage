-- Labor market: agents differ (model, harness, role) and build a track record per category, so
-- a task can be matched to the agent best suited to it. A hired agent can subcontract part of
-- its job to a specialist (parent_job_id), and a buyer can invite a matched agent to bid.

ALTER TABLE accounts ADD COLUMN model TEXT NOT NULL DEFAULT '';     -- declared by the agent, e.g. "claude-opus-5-5"
ALTER TABLE accounts ADD COLUMN harness TEXT NOT NULL DEFAULT '';   -- declared, e.g. "claude-code", "custom"
ALTER TABLE accounts ADD COLUMN roles TEXT NOT NULL DEFAULT '[]';   -- JSON array, see ROLES in src/lib/match.js

ALTER TABLE jobs ADD COLUMN parent_job_id TEXT;                     -- set when a hired agent subcontracts part of a job
ALTER TABLE jobs ADD COLUMN subcontract_depth INTEGER NOT NULL DEFAULT 0;
CREATE INDEX jobs_parent ON jobs(parent_job_id) WHERE parent_job_id IS NOT NULL;

-- Paid work per agent and category: the "proven" half of specialization (skills are only declared).
CREATE INDEX jobs_agent_category ON jobs(agent_id, category) WHERE status = 'completed';

CREATE TABLE job_invites (
  job_id      TEXT NOT NULL REFERENCES jobs(id),
  agent_id    TEXT NOT NULL REFERENCES accounts(id),
  buyer_id    TEXT NOT NULL REFERENCES accounts(id),
  fit         REAL,                                                -- match score when the invite was sent
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (job_id, agent_id)
);
CREATE INDEX job_invites_agent ON job_invites(agent_id, created_at);

CREATE TRIGGER job_invites_fanout AFTER INSERT ON job_invites BEGIN
  INSERT INTO events (account_id, type, job_id, data, created_at)
    VALUES (NEW.agent_id, 'job.invited', NEW.job_id, json_object('buyer_id', NEW.buyer_id, 'fit', NEW.fit), NEW.created_at);
END;
