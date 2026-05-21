CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'requirement_type') THEN
    CREATE TYPE requirement_type AS ENUM ('todo', 'bug');
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'requirement_source') THEN
    CREATE TYPE requirement_source AS ENUM ('whatsapp', 'call', 'email');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS planning (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL UNIQUE,
  description text
);

CREATE TABLE IF NOT EXISTS features (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  planning_id uuid NOT NULL REFERENCES planning(id) ON DELETE CASCADE,
  title text NOT NULL,
  logic_summary text,
  UNIQUE (planning_id, title)
);

CREATE TABLE IF NOT EXISTS requirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  feature_id uuid NOT NULL REFERENCES features(id) ON DELETE CASCADE,
  type requirement_type NOT NULL,
  source requirement_source NOT NULL,
  core_logic text NOT NULL,
  created_at timestamp NOT NULL DEFAULT now()
);
