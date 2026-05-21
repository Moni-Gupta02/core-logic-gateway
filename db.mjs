import { Pool } from "pg";

export function createDbPool() {
  const connectionString = String(process.env.DATABASE_URL ?? "").trim();
  if (!connectionString) return null;
  return new Pool({ connectionString });
}

export async function initSchema(pool) {
  if (!pool) return;
  const sql = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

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

CREATE INDEX IF NOT EXISTS idx_planning_title_trgm ON planning USING gin (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_features_title_trgm ON features USING gin (title gin_trgm_ops);
`;
  await pool.query(sql);
}

export async function saveRequirement(pool, payload) {
  if (!pool) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const planningTitle = String(payload.planningTitle ?? "").trim();
    const featureTitle = String(payload.featureTitle ?? "").trim();
    if (!planningTitle) throw new Error("planningTitle is required");
    if (!featureTitle) throw new Error("featureTitle is required");

    // Reuse existing planning/feature rows when present (no upsert).
    let planningId = null;
    const planningExisting = await client.query(`SELECT id FROM planning WHERE title = $1`, [planningTitle]);
    if (planningExisting.rows[0]?.id) {
      planningId = planningExisting.rows[0].id;
    } else {
      const planningRes = await client.query(
        `INSERT INTO planning (title, description)
         VALUES ($1, $2)
         RETURNING id`,
        [planningTitle, payload.planningDescription ?? null]
      );
      planningId = planningRes.rows[0].id;
    }

    let featureId = null;
    const featureExisting = await client.query(
      `SELECT id FROM features WHERE planning_id = $1 AND title = $2`,
      [planningId, featureTitle]
    );
    if (featureExisting.rows[0]?.id) {
      featureId = featureExisting.rows[0].id;
    } else {
      const featureRes = await client.query(
        `INSERT INTO features (planning_id, title, logic_summary)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [planningId, featureTitle, payload.logicSummary ?? null]
      );
      featureId = featureRes.rows[0].id;
    }

    const reqRes = await client.query(
      `INSERT INTO requirements (feature_id, type, source, core_logic)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [featureId, payload.type, payload.source, payload.coreLogic]
    );

    await client.query("COMMIT");
    return reqRes.rows[0].id;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function listAllPlannings(pool) {
  if (!pool) return [];
  const r = await pool.query(`select id, title from planning order by title asc`);
  return r.rows ?? [];
}

export async function listAllFeaturesWithPlanning(pool) {
  if (!pool) return [];
  const r = await pool.query(
    `select f.id, f.title, p.title as planning_title
     from features f
     join planning p on p.id = f.planning_id
     order by p.title asc, f.title asc`
  );
  return r.rows ?? [];
}

// "Semantic-ish" search using Postgres built-ins: full-text + trigram similarity.
export async function searchPlannings(pool, needle, limit = 10) {
  if (!pool) return [];
  const q = String(needle ?? "").trim();
  if (!q) return [];
  const r = await pool.query(
    `
    select
      p.id,
      p.title,
      greatest(similarity(p.title, $1), ts_rank(to_tsvector('simple', p.title), plainto_tsquery('simple', $1))) as score
    from planning p
    where p.title % $1
       or to_tsvector('simple', p.title) @@ plainto_tsquery('simple', $1)
    order by score desc, p.title asc
    limit $2
    `,
    [q, limit]
  );
  return r.rows ?? [];
}

export async function searchFeaturesWithPlanning(pool, needle, limit = 10) {
  if (!pool) return [];
  const q = String(needle ?? "").trim();
  if (!q) return [];
  const r = await pool.query(
    `
    select
      f.id,
      f.title,
      p.title as planning_title,
      greatest(
        similarity(p.title || ' ' || f.title, $1),
        similarity(f.title, $1),
        ts_rank(to_tsvector('simple', p.title || ' ' || f.title), plainto_tsquery('simple', $1))
      ) as score
    from features f
    join planning p on p.id = f.planning_id
    where (p.title || ' ' || f.title) % $1
       or f.title % $1
       or to_tsvector('simple', p.title || ' ' || f.title) @@ plainto_tsquery('simple', $1)
    order by score desc, p.title asc, f.title asc
    limit $2
    `,
    [q, limit]
  );
  return r.rows ?? [];
}

