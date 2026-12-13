#!/usr/bin/env npx tsx
/**
 * Llena cola hasta target: second-pass → cooldown → silent exhausted relajado.
 *   npx tsx scripts/public-owner-leads/_fill-queue-to-target.ts [target=1300]
 */
import fs from 'fs';
import path from 'path';
import pg from 'pg';

function loadEnvFile(name: string): void {
  const p = path.join(process.cwd(), name);
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const eq = t.indexOf('=');
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadEnvFile('.env.outreach.local');
loadEnvFile('.env.local');

const TARGET = Number(process.argv[2] || 1300);

async function main() {
  const pool = new pg.Pool({
    connectionString:
      process.env.POSTGRES_URL_NON_POOLING ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_URL,
    ssl: { rejectUnauthorized: false },
    max: 1,
  });

  const countQ = async () =>
    Number(
      (
        await pool.query(
          `SELECT COUNT(*)::int AS n FROM public_owner_leads
           WHERE status='queued' AND opted_out=false`
        )
      ).rows[0]?.n || 0
    );

  const day = new Date().toISOString().slice(0, 10);
  let queued = await countQ();
  const stats: Record<string, number> = { start: queued };

  // 1) second-pass virgen
  if (queued < TARGET) {
    const note = `second-pass-call:${day}`;
    const need = TARGET - queued;
    const r = await pool.query(
      `WITH cte AS (
         SELECT id FROM public_owner_leads
         WHERE status='sent' AND opted_out=false
           AND opened_at IS NULL AND clicked_at IS NULL AND signed_up_at IS NULL
           AND sequence_status='exhausted'
           AND COALESCE(touch_count,0) <= 6
           AND sent_at < NOW() - INTERVAL '7 days'
           AND COALESCE(notes,'') NOT ILIKE '%second-pass-call%'
           AND COALESCE(notes,'') NOT ILIKE '%cooldown-pass%'
         ORDER BY sent_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE public_owner_leads p
       SET status='queued', queued_at=NOW(), sequence_status='active',
           next_touch_at=NULL, next_touch_kind=NULL, touch_count=0,
           notes=CASE WHEN notes IS NULL OR notes='' THEN $2 ELSE notes||' | '||$2 END,
           updated_at=NOW()
       FROM cte WHERE p.id=cte.id RETURNING p.id`,
      [need, note]
    );
    stats.secondPass = r.rowCount || 0;
    queued = await countQ();
  }

  // 2) cooldown ≥14d (ya tuvieron second-pass)
  if (queued < TARGET) {
    const note = `cooldown-pass:${day}`;
    const need = TARGET - queued;
    const r = await pool.query(
      `WITH cte AS (
         SELECT id FROM public_owner_leads
         WHERE status='sent' AND opted_out=false
           AND opened_at IS NULL AND clicked_at IS NULL AND signed_up_at IS NULL
           AND sequence_status='exhausted'
           AND COALESCE(notes,'') ILIKE '%second-pass-call%'
           AND COALESCE(notes,'') NOT ILIKE '%cooldown-pass:'||$2||'%'
           AND COALESCE(last_touch_at, sent_at) < NOW() - INTERVAL '14 days'
         ORDER BY COALESCE(last_touch_at, sent_at) ASC
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE public_owner_leads p
       SET status='queued', queued_at=NOW(), sequence_status='active',
           next_touch_at=NULL, next_touch_kind=NULL, touch_count=0,
           notes=CASE WHEN notes IS NULL OR notes='' THEN $3 ELSE notes||' | '||$3 END,
           updated_at=NOW()
       FROM cte WHERE p.id=cte.id RETURNING p.id`,
      [need, day, note]
    );
    stats.cooldown = r.rowCount || 0;
    queued = await countQ();
  }

  // 3) silent exhausted con last_touch ≥10d (aunque abrieran hace mucho y no click)
  if (queued < TARGET) {
    const note = `soft-requeue:${day}`;
    const need = TARGET - queued;
    const r = await pool.query(
      `WITH cte AS (
         SELECT id FROM public_owner_leads
         WHERE status='sent' AND opted_out=false
           AND clicked_at IS NULL AND signed_up_at IS NULL
           AND sequence_status='exhausted'
           AND opened_at IS NULL
           AND COALESCE(last_touch_at, sent_at) < NOW() - INTERVAL '10 days'
           AND COALESCE(notes,'') NOT ILIKE '%'||$3||'%'
         ORDER BY COALESCE(last_touch_at, sent_at) ASC
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE public_owner_leads p
       SET status='queued', queued_at=NOW(), sequence_status='active',
           next_touch_at=NULL, next_touch_kind=NULL, touch_count=0,
           notes=CASE WHEN notes IS NULL OR notes='' THEN $2 ELSE notes||' | '||$2 END,
           updated_at=NOW()
       FROM cte WHERE p.id=cte.id RETURNING p.id`,
      [need, note, note]
    );
    stats.soft = r.rowCount || 0;
    queued = await countQ();
  }

  // 4) opened pero sin click, exhausted, frío ≥21d
  if (queued < TARGET) {
    const note = `open-no-click-requeue:${day}`;
    const need = TARGET - queued;
    const r = await pool.query(
      `WITH cte AS (
         SELECT id FROM public_owner_leads
         WHERE status='sent' AND opted_out=false
           AND opened_at IS NOT NULL AND clicked_at IS NULL AND signed_up_at IS NULL
           AND sequence_status='exhausted'
           AND COALESCE(last_touch_at, sent_at) < NOW() - INTERVAL '21 days'
           AND COALESCE(notes,'') NOT ILIKE '%'||$3||'%'
         ORDER BY COALESCE(last_touch_at, sent_at) ASC
         LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE public_owner_leads p
       SET status='queued', queued_at=NOW(), sequence_status='active',
           next_touch_at=NULL, next_touch_kind=NULL, touch_count=0,
           notes=CASE WHEN notes IS NULL OR notes='' THEN $2 ELSE notes||' | '||$2 END,
           updated_at=NOW()
       FROM cte WHERE p.id=cte.id RETURNING p.id`,
      [need, note, note]
    );
    stats.openNoClick = r.rowCount || 0;
    queued = await countQ();
  }

  console.log(JSON.stringify({ target: TARGET, queued, ...stats }, null, 2));
  await pool.end();
  if (queued < Math.min(TARGET, 800)) process.exitCode = 2;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
