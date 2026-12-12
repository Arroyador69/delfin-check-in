/**
 * Tras cada oleada de envío: rellenar cola hasta MIN_QUEUED (~1000).
 * Datos abiertos multi-CCAA + semillas + OSM + extract.
 * Nunca dejar recámara vacía; si falla → Telegram alerta.
 */

import { sql } from '@/lib/db';
import {
  PUBLIC_OWNER_LEADS_EXTRACT_PER_RUN,
  PUBLIC_OWNER_LEADS_MIN_QUEUED,
} from './constants';
import {
  ensureSpainAgencySourceQueue,
  ensureSpainVacationSourceQueue,
  recycleEmptySources,
  recycleRichSources,
} from './ensure-source-queue';
import { importAllOpenDataToQueue } from './import-opendata';
import { extractPublicEmailsFromUrl, normalizeUrl } from './extract-web';
import { sleep } from './fetch-html';
import {
  domainFromUrl,
  isPlausiblePublicEmail,
  scoreEmailForSource,
} from './emails';
import { isBlockedOutreachHost } from './blocked-hosts';
import { hostSuggestsNonVacation } from './spain-vacation-filter';
import { notifyQueueStarvation } from './captacion-telegram';

export type RefillResult = {
  target: number;
  queuedBefore: number;
  queuedAfter: number;
  opendataQueued: number;
  extracted: number;
  recycled: number;
  sourcesQueued?: number;
  /** Silents exhausted reencolados (segunda pasada cold + CTA llamada). */
  secondPassQueued?: number;
  errors: string[];
  starvationAlerted?: boolean;
};

async function countQueued(): Promise<number> {
  const r = await sql`
    SELECT COUNT(*)::int AS n FROM public_owner_leads
    WHERE status = 'queued' AND opted_out = false
  `;
  return Number(r.rows[0]?.n || 0);
}

async function promoteNewToQueued(limit: number): Promise<number> {
  const r = await sql`
    WITH cte AS (
      SELECT id FROM public_owner_leads
      WHERE status = 'new' AND opted_out = false
      ORDER BY created_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public_owner_leads p
    SET status = 'queued', queued_at = COALESCE(queued_at, NOW()), updated_at = NOW()
    FROM cte WHERE p.id = cte.id
    RETURNING p.id
  `;
  return r.rows.length;
}

/**
 * Cuando opendata/extract no dan leads nuevos: reencola silents exhausted
 * (nunca abrieron) como cold de segunda pasada. Evita cola=0.
 */
async function requeueSilentSecondPass(limit: number): Promise<number> {
  if (limit <= 0) return 0;
  const note = `second-pass-call:${new Date().toISOString().slice(0, 10)}`;
  const r = await sql`
    WITH cte AS (
      SELECT id
      FROM public_owner_leads
      WHERE status = 'sent'
        AND opted_out = false
        AND opened_at IS NULL
        AND clicked_at IS NULL
        AND signed_up_at IS NULL
        AND sequence_status = 'exhausted'
        AND COALESCE(touch_count, 0) <= 4
        AND sent_at < NOW() - INTERVAL '10 days'
        AND COALESCE(notes, '') NOT ILIKE '%second-pass-call%'
      ORDER BY sent_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public_owner_leads p
    SET status = 'queued',
        queued_at = NOW(),
        sequence_status = 'active',
        next_touch_at = NULL,
        next_touch_kind = NULL,
        touch_count = 0,
        notes = CASE
          WHEN notes IS NULL OR notes = '' THEN ${note}
          ELSE notes || ' | ' || ${note}
        END,
        updated_at = NOW()
    FROM cte
    WHERE p.id = cte.id
    RETURNING p.id
  `;
  return r.rows.length;
}

/** Tercera pasada: ya tuvieron second-pass, frío ≥21 días, siguen silent. */
async function requeueSilentCooldownPass(limit: number): Promise<number> {
  if (limit <= 0) return 0;
  const note = `cooldown-pass:${new Date().toISOString().slice(0, 10)}`;
  const r = await sql`
    WITH cte AS (
      SELECT id
      FROM public_owner_leads
      WHERE status = 'sent'
        AND opted_out = false
        AND opened_at IS NULL
        AND clicked_at IS NULL
        AND signed_up_at IS NULL
        AND sequence_status = 'exhausted'
        AND COALESCE(notes, '') ILIKE '%second-pass-call%'
        AND COALESCE(notes, '') NOT ILIKE '%cooldown-pass%'
        AND COALESCE(last_touch_at, sent_at) < NOW() - INTERVAL '21 days'
      ORDER BY COALESCE(last_touch_at, sent_at) ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public_owner_leads p
    SET status = 'queued',
        queued_at = NOW(),
        sequence_status = 'active',
        next_touch_at = NULL,
        next_touch_kind = NULL,
        touch_count = 0,
        notes = CASE
          WHEN notes IS NULL OR notes = '' THEN ${note}
          ELSE notes || ' | ' || ${note}
        END,
        updated_at = NOW()
    FROM cte
    WHERE p.id = cte.id
    RETURNING p.id
  `;
  return r.rows.length;
}

/**
 * Rellena hasta `target` (default MIN_QUEUED=1000). Idempotente.
 */
export async function refillQueuedStock(opts?: {
  target?: number;
  extractLimit?: number;
  opendataLimit?: number;
  /** Oleadas: omitir opendata/OSM lentos (prepare hace el gordo). */
  light?: boolean;
  /** Si true, alerta Telegram cuando no se alcanza un mínimo usable. */
  alertIfStarved?: boolean;
  /** Umbral bajo el cual se considera “sin combustible”. */
  starveBelow?: number;
}): Promise<RefillResult> {
  const target = opts?.target ?? PUBLIC_OWNER_LEADS_MIN_QUEUED;
  const extractLimit =
    opts?.extractLimit ?? Math.max(PUBLIC_OWNER_LEADS_EXTRACT_PER_RUN, 40);
  const opendataLimit = opts?.opendataLimit ?? 200;
  const light = opts?.light === true || opendataLimit <= 0;
  const alertIfStarved = opts?.alertIfStarved !== false;
  const starveBelow = opts?.starveBelow ?? 50;
  const errors: string[] = [];
  const queuedBefore = await countQueued();
  let opendataQueued = 0;
  let sourcesQueued = 0;
  let extracted = 0;
  let recycled = 0;
  let secondPassQueued = 0;
  let starvationAlerted = false;

  if (queuedBefore >= target) {
    return {
      target,
      queuedBefore,
      queuedAfter: queuedBefore,
      opendataQueued: 0,
      extracted: 0,
      recycled: 0,
      sourcesQueued: 0,
      secondPassQueued: 0,
      errors: [],
    };
  }

  const emergency = queuedBefore < starveBelow;

  try {
    await ensureSpainVacationSourceQueue();
    await ensureSpainAgencySourceQueue();
    recycled = await recycleEmptySources(
      emergency ? 180 : 80,
      emergency ? 0 : 6
    );
    // Cola muerta: reabrir webs con email previo para sacar aliases (info@/reservas@)
    if (queuedBefore < 200 || light) {
      const rich = await recycleRichSources(
        emergency ? 100 : 50,
        emergency ? 12 : 48
      );
      recycled += rich;
      if (rich) errors.push(`recycleRich=${rich}`);
    }
  } catch (e) {
    errors.push(`seed:${e instanceof Error ? e.message : String(e)}`);
  }

  if (!light) {
    try {
      const od = await importAllOpenDataToQueue({
        limitPerSource: Math.max(80, Math.floor(opendataLimit / 2)),
        websiteLimitPerSource: emergency ? 200 : 120,
      });
      opendataQueued = od.queued;
      sourcesQueued = od.sourcesQueued;
      for (const r of od.results) {
        errors.push(
          `opendata:${r.source}:queued=${r.queued}:webs=${r.sourcesQueued}`
        );
      }
    } catch (e) {
      errors.push(`opendata:${e instanceof Error ? e.message : String(e)}`);
    }

    // OSM soft (no tumbar el refill si Overpass cae)
    try {
      const { discoverOwnerSitesByPlace } = await import('./discover-by-place');
      const disc = await discoverOwnerSitesByPlace({
        maxPlaces: emergency ? 10 : 6,
        maxCandidates: emergency ? 60 : 35,
        delayMs: 280,
        deadlineMs: emergency ? 70_000 : 45_000,
        waveOffset: Math.floor(Date.now() / 60_000) % 8,
      });
      for (const url of disc.candidateUrls) {
        await sql`
          INSERT INTO public_owner_lead_sources (url, status)
          VALUES (${url}, 'pending')
          ON CONFLICT (url) DO NOTHING
        `;
      }
      for (const row of disc.emailsFromOsm) {
        const host = String(row.website || '')
          .replace(/^https?:\/\//i, '')
          .replace(/^www\./i, '')
          .split('/')[0]
          .toLowerCase();
        if (!host) continue;
        await sql`
          INSERT INTO public_owner_leads (email, domain, source_url, status, notes, queued_at)
          VALUES (
            ${row.email},
            ${host},
            ${row.website},
            'queued',
            ${`refill-osm:${row.place}`},
            NOW()
          )
          ON CONFLICT (email) DO NOTHING
        `;
      }
      errors.push(
        `osm:places=${disc.places.length}:webs=${disc.candidateUrls.length}:emails=${disc.emailsFromOsm.length}`
      );
    } catch (e) {
      errors.push(`osm:${e instanceof Error ? e.message : String(e)}`);
    }
  } else {
    errors.push('light:skip_opendata_osm');
  }

  const pending = await sql`
    SELECT id, url FROM public_owner_lead_sources
    WHERE status = 'pending'
    ORDER BY created_at DESC
    LIMIT ${extractLimit}
  `;

  // Solo dedupe por email (nunca reenviar al mismo). Mismo dominio OK
  // (reservas@ / info@ / comercial@ del mismo hotel son leads distintos).
  const usedEmail = new Set<string>();
  const already = await sql`
    SELECT lower(email) AS e
    FROM public_owner_leads WHERE status IN ('sent', 'queued', 'new', 'bounced')
  `;
  for (const r of already.rows) {
    if (r.e) usedEmail.add(String(r.e));
  }

  for (const row of pending.rows) {
    if ((await countQueued()) >= target) break;
    const url = normalizeUrl(String(row.url || ''));
    if (!url || isBlockedOutreachHost(url) || hostSuggestsNonVacation(url)) {
      await sql`
        UPDATE public_owner_lead_sources
        SET status = 'blocked', last_scraped_at = NOW() WHERE id = ${row.id}::uuid
      `;
      continue;
    }
    try {
      const { leads, blocked, error } = await extractPublicEmailsFromUrl(url);
      if (blocked) {
        await sql`
          UPDATE public_owner_lead_sources
          SET status = 'blocked', last_error = ${error || 'blocked'}, last_scraped_at = NOW()
          WHERE id = ${row.id}::uuid
        `;
        continue;
      }
      let found = 0;
      for (const lead of leads) {
        const email = lead.email.toLowerCase();
        const domain = (lead.domain || domainFromUrl(lead.source_url) || '').replace(
          /^www\./,
          ''
        );
        if (!isPlausiblePublicEmail(email) || scoreEmailForSource(email, lead.source_url) < 0) {
          continue;
        }
        if (usedEmail.has(email)) continue;
        const aud = lead.audience || 'owner';
        const note = `refill:${aud}:${new Date().toISOString().slice(0, 10)}`;
        const ins = await sql`
          INSERT INTO public_owner_leads (email, domain, source_url, status, notes, queued_at)
          VALUES (${email}, ${domain}, ${lead.source_url}, 'queued', ${note}, NOW())
          ON CONFLICT (email) DO NOTHING
          RETURNING id
        `;
        if (ins.rows[0]) {
          found++;
          extracted++;
          usedEmail.add(email);
        }
      }
      await sql`
        UPDATE public_owner_lead_sources
        SET status = 'done', emails_found = ${found}, last_scraped_at = NOW(), updated_at = NOW()
        WHERE id = ${row.id}::uuid
      `;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      errors.push(`extract:${msg.slice(0, 80)}`);
      await sql`
        UPDATE public_owner_lead_sources
        SET status = 'failed', last_error = ${msg.slice(0, 400)}, last_scraped_at = NOW()
        WHERE id = ${row.id}::uuid
      `;
    }
    await sleep(300);
  }

  await promoteNewToQueued(target);

  // Segunda pasada opendata si aún falta (nunca en modo light)
  let mid = await countQueued();
  if (!light && mid < target) {
    try {
      const od2 = await importAllOpenDataToQueue({
        limitPerSource: Math.min(200, target - mid + 40),
        websiteLimitPerSource: 80,
      });
      opendataQueued += od2.queued;
      sourcesQueued += od2.sourcesQueued;
    } catch (e) {
      errors.push(`opendata2:${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Opendata/extract agotados → silents exhausted (cola nunca a 0)
  mid = await countQueued();
  if (mid < target) {
    try {
      const need = target - mid;
      const n1 = await requeueSilentSecondPass(need);
      secondPassQueued += n1;
      if (n1) errors.push(`secondPass=${n1}`);
      mid = await countQueued();
      if (mid < target) {
        const n2 = await requeueSilentCooldownPass(target - mid);
        secondPassQueued += n2;
        if (n2) errors.push(`cooldownPass=${n2}`);
      }
    } catch (e) {
      errors.push(
        `secondPass:${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  const queuedAfter = await countQueued();

  if (alertIfStarved && queuedAfter < starveBelow) {
    try {
      const sent = await sql`
        SELECT COUNT(*)::int AS n FROM public_owner_leads
        WHERE status = 'sent'
          AND sent_at >= date_trunc('day', NOW() AT TIME ZONE 'Europe/Madrid')
            AT TIME ZONE 'Europe/Madrid'
      `;
      const tg = await notifyQueueStarvation({
        queuedAfter,
        sentToday: Number(sent.rows[0]?.n || 0),
        target,
        detail: errors.slice(0, 4).join(' · '),
      });
      starvationAlerted = tg.ok;
    } catch (e) {
      errors.push(
        `starvation-tg:${e instanceof Error ? e.message : String(e)}`
      );
    }
  }

  return {
    target,
    queuedBefore,
    queuedAfter,
    opendataQueued,
    extracted,
    recycled,
    sourcesQueued,
    secondPassQueued,
    errors: errors.slice(0, 16),
    starvationAlerted,
  };
}
