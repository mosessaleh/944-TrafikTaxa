import fs from 'fs';
import path from 'path';
import OpenAI from 'openai';
import { safeEstimateDistance, safeEstimateDistanceFinal } from '@/lib/geocode-safe';
import { computeBase, computePriceWithDetails } from '@/lib/price';
import { isPeakHour } from '@/lib/peak-hours';
import { prisma } from '@/lib/db';

const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const trips = [
  {
    id: 1,
    pickup: 'Frederiksberg Hospital',
    dropoff: 'Københavns Lufthavn',
    when: '2026-11-23T15:00:00+01:00',
    label: 'Monday 15:00',
  },
  {
    id: 2,
    pickup: 'Nørrebro Station',
    dropoff: 'Herlev Hospital',
    when: '2026-11-23T16:00:00+01:00',
    label: 'Monday 16:00',
  },
  {
    id: 3,
    pickup: 'Roskilde Station',
    dropoff: 'Østerport Station',
    when: '2026-11-24T07:30:00+01:00',
    label: 'Tuesday 07:30',
  },
];

async function askAI(pickup: string, dropoff: string, label: string) {
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY || '', maxRetries: 1, timeout: 8000 });
  const r = await openai.chat.completions.create({
    model: 'gpt-4o-mini',
    temperature: 0.2,
    max_tokens: 600,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'You are a taxi dispatch assistant in Copenhagen, Denmark. Estimate the driving distance in km and the driving duration in minutes for a taxi trip between two locations at a specific departure time. Consider typical Copenhagen traffic at that time of day. Reply ONLY with JSON: {"distanceKm": number, "durationMin": number, "traffic": "light|normal|heavy"}',
      },
      {
        role: 'user',
        content: `Trip: from "${pickup}" to "${dropoff}" in Copenhagen, Denmark, departing ${label}.`,
      },
    ],
  });
  const content = r.choices[0]?.message?.content || '{}';
  return JSON.parse(content.match(/\{[\s\S]*\}/)?.[0] || content);
}

function fmt(n: number, d = 1) {
  return Number.isFinite(n) ? n.toFixed(d) : '?';
}

async function main() {
  const vts = await prisma.vehicleType.findMany({ where: { active: true } });
  console.log('أنواع المركبات النشطة:', vts.map((v) => `${v.key}(${v.id}) x${v.multiplier}`).join(', '));
  console.log('');

  for (const trip of trips) {
    const at = new Date(trip.when);
    const peak = isPeakHour(at);
    console.log(`════════ الرحلة ${trip.id}: ${trip.pickup} → ${trip.dropoff} (${trip.label}, ${peak ? 'ذروة' : 'عادية'}) ════════`);

    let ai: any = null;
    try {
      ai = await askAI(trip.pickup, trip.dropoff, trip.label);
    } catch (e) {
      console.log('AI error:', e instanceof Error ? e.message : e);
    }

    let early: any = null;
    try {
      early = await safeEstimateDistance({ address: trip.pickup }, { address: trip.dropoff }, at);
    } catch (e) {
      console.log('OSRM error:', e instanceof Error ? e.message : e);
    }

    let finalR: any = null;
    try {
      finalR = await safeEstimateDistanceFinal({ address: trip.pickup }, { address: trip.dropoff }, at);
    } catch (e) {
      console.log('Final error:', e instanceof Error ? e.message : e);
    }

    const rows: { name: string; km: number | null; min: number | null }[] = [
      { name: 'الذكاء الاصطناعي (gpt-4o-mini)', km: ai?.distanceKm ?? null, min: ai?.durationMin ?? null },
      { name: 'الاستراتيجية: OSRM (تقدير مبكر)', km: early?.distanceKm ?? null, min: early?.durationMin ?? null },
      { name: 'الاستراتيجية: Google (تقدير نهائي)', km: finalR?.distanceKm ?? null, min: finalR?.durationMin ?? null },
    ];

    console.log('');
    console.log('المصدر                            | المسافة كم | الزمن دقيقة | السعر الأساسي DKK | SEDAN5 | SEVEN_NO_BAG | VAN | LIMO');
    console.log('-'.repeat(140));

    for (const row of rows) {
      if (row.km == null || row.min == null) {
        console.log(`${row.name.padEnd(38, ' ')} | فشل التقدير`);
        continue;
      }
      const base = await computeBase(row.km, row.min, at);
      const prices: string[] = [];
      for (const vt of vts) {
        const d = await computePriceWithDetails(row.km, row.min, at, vt.id, { isScheduled: true });
        prices.push(String(d.finalPrice));
      }
      console.log(
        `${row.name.padEnd(38, ' ')} | ${fmt(row.km).padStart(9)} | ${fmt(row.min).padStart(9)} | ${String(base).padStart(17)} | ${prices.join(' | ')}`
      );
    }

    if (ai && finalR) {
      const dDelta = ((ai.distanceKm - finalR.distanceKm) / finalR.distanceKm) * 100;
      const tDelta = ((ai.durationMin - finalR.durationMin) / finalR.durationMin) * 100;
      const aiBase = await computeBase(ai.distanceKm, ai.durationMin, at);
      const gBase = await computeBase(finalR.distanceKm, finalR.durationMin, at);
      const pDelta = ((aiBase - gBase) / gBase) * 100;
      console.log('');
      console.log(
        `انحراف الذكاء عن Google: المسافة ${dDelta >= 0 ? '+' : ''}${fmt(dDelta)}% | الزمن ${tDelta >= 0 ? '+' : ''}${fmt(tDelta)}% | السعر الأساسي ${pDelta >= 0 ? '+' : ''}${fmt(pDelta)}% (AI=${aiBase} DKK vs Google=${gBase} DKK)`
      );
      if (ai.traffic) console.log(`وصف الزحام من الذكاء: ${ai.traffic}`);
    }
    console.log('');
    console.log('');
  }

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
