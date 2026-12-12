#!/usr/bin/env npx tsx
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

async function main() {
  const pool = new pg.Pool({
    connectionString:
      process.env.POSTGRES_URL_NON_POOLING ||
      process.env.DATABASE_URL ||
      process.env.POSTGRES_URL,
    ssl: { rejectUnauthorized: false },
    max: 1,
  });

  const outreach = await pool.query(`
    SELECT
      COUNT(*) FILTER (
        WHERE last_touch_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
          AND last_touch_kind IN ('cold','fu_click','fu_open','fu_silent','fu_recovery')
      )::int AS touches_today,
      COUNT(*) FILTER (
        WHERE last_touch_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
          AND last_touch_kind = 'cold'
      )::int AS cold_today,
      COUNT(*) FILTER (
        WHERE last_touch_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
          AND last_touch_kind IN ('fu_click','fu_open','fu_silent','fu_recovery')
      )::int AS fu_today,
      COUNT(*) FILTER (
        WHERE status='sent'
          AND sent_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
            AT TIME ZONE 'Europe/Madrid'
      )::int AS first_cold_sent_today,
      COUNT(*) FILTER (WHERE status='queued' AND opted_out=false)::int AS queued,
      COUNT(*) FILTER (WHERE status='sent')::int AS sent_total,
      COUNT(*) FILTER (
        WHERE opened_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
      )::int AS opens_today,
      COUNT(*) FILTER (
        WHERE clicked_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
      )::int AS clicks_today,
      COUNT(*) FILTER (
        WHERE signed_up_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
          AT TIME ZONE 'Europe/Madrid'
      )::int AS signups_today
    FROM public_owner_leads
  `);

  const byKind = await pool.query(`
    SELECT last_touch_kind AS kind, COUNT(*)::int AS n
    FROM public_owner_leads
    WHERE last_touch_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
      AT TIME ZONE 'Europe/Madrid'
      AND last_touch_kind IN ('cold','fu_click','fu_open','fu_silent','fu_recovery')
    GROUP BY 1 ORDER BY 2 DESC
  `);

  let calls: Record<string, unknown> = { table: false };
  try {
    const summary = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status='confirmed')::int AS confirmed,
        COUNT(*) FILTER (WHERE status='cancelled')::int AS cancelled,
        COUNT(*) FILTER (
          WHERE status='confirmed' AND start_at >= NOW()
        )::int AS upcoming,
        COUNT(*) FILTER (
          WHERE created_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
            AT TIME ZONE 'Europe/Madrid'
        )::int AS booked_today,
        COUNT(*) FILTER (
          WHERE created_at >= NOW() - INTERVAL '7 days'
        )::int AS booked_7d
      FROM sales_call_bookings
    `);
    const upcoming = await pool.query(`
      SELECT name, email, source, status,
        to_char(start_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') AS when_madrid,
        comments
      FROM sales_call_bookings
      WHERE status = 'confirmed' AND start_at >= NOW() - INTERVAL '1 hour'
      ORDER BY start_at ASC
      LIMIT 20
    `);
    const recent = await pool.query(`
      SELECT name, email, source, status,
        to_char(created_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') AS created_madrid,
        to_char(start_at AT TIME ZONE 'Europe/Madrid', 'YYYY-MM-DD HH24:MI') AS when_madrid
      FROM sales_call_bookings
      ORDER BY created_at DESC
      LIMIT 15
    `);
    calls = {
      table: true,
      ...summary.rows[0],
      upcoming: upcoming.rows,
      recent: recent.rows,
    };
  } catch (e) {
    calls = {
      table: false,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  console.log(
    JSON.stringify(
      { outreach: outreach.rows[0], byKind: byKind.rows, calls },
      null,
      2
    )
  );
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
