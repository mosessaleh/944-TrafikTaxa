'use client';

import { useCallback, useEffect, useState } from 'react';

type SpecialPricingRow = {
  id: number;
  date: string;
  fromTime: string;
  endDate: string | null;
  toTime: string;
  basePrice: number;
  perKm: number;
  perMin: number;
  note: string | null;
};

type GeneralRates = {
  dayBase: number;
  dayPerKm: number;
  dayPerMin: number;
  nightBase: number;
  nightPerKm: number;
  nightPerMin: number;
  minImmediatePrice: number;
  minScheduledPrice: number;
};

const EMPTY_FORM = {
  id: null as number | null,
  date: '',
  fromTime: '',
  endDate: '',
  toTime: '',
  basePrice: '',
  perKm: '',
  perMin: '',
  note: ''
};

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d)
    .reduce((acc, p) => (p.type === 'year' ? acc + p.value : p.type === 'month' ? acc + p.value : p.type === 'day' ? acc + p.value : acc), '')
    .replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
}

function fmtDateDisplay(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Copenhagen', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' }).format(d);
}

// Accepts both "12.75" and Danish "12,75"
function parseNum(v: string): number {
  const n = Number(String(v ?? '').replace(',', '.').trim());
  return Number.isFinite(n) ? n : NaN;
}

export default function AdminPricingClient() {
  const [general, setGeneral] = useState<GeneralRates | null>(null);
  const [specials, setSpecials] = useState<SpecialPricingRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [gform, setGform] = useState<Record<string, string>>({});

  const flash = (ok: boolean, text: string) => {
    setMessage({ ok, text });
    setTimeout(() => setMessage(null), 4000);
  };

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/pricing');
      const j = await r.json();
      if (j?.ok) {
        setGeneral(j.general);
        setSpecials(j.specials || []);
        setGform({
          dayBase: String(j.general.dayBase ?? ''),
          dayPerKm: String(j.general.dayPerKm ?? ''),
          dayPerMin: String(j.general.dayPerMin ?? ''),
          nightBase: String(j.general.nightBase ?? ''),
          nightPerKm: String(j.general.nightPerKm ?? ''),
          nightPerMin: String(j.general.nightPerMin ?? ''),
          minImmediatePrice: String(j.general.minImmediatePrice ?? 0),
          minScheduledPrice: String(j.general.minScheduledPrice ?? 0)
        });
      }
    } catch (e) {
      console.error('Failed to load pricing', e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const setG = (key: string, value: string) => setGform((prev) => ({ ...prev, [key]: value }));

  const saveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingGeneral(true);
    try {
      const numFields = ['dayBase', 'dayPerKm', 'dayPerMin', 'nightBase', 'nightPerKm', 'nightPerMin', 'minImmediatePrice', 'minScheduledPrice'];
      const payload: Record<string, number> = {};
      for (const key of numFields) {
        const n = parseNum(gform[key] ?? '');
        if (!Number.isFinite(n) || n < 0) {
          flash(false, `Invalid number in "${key}" — use digits with up to 2 decimals`);
          return;
        }
        payload[key] = Math.round(n * 100) / 100;
      }
      const r = await fetch('/api/admin/pricing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const j = await r.json();
      if (j?.ok) {
        flash(true, 'General rates saved');
        setGeneral(payload as unknown as GeneralRates);
      } else {
        flash(false, j?.error || 'Failed to save rates');
      }
    } catch (e) {
      flash(false, 'Failed to save rates');
    } finally {
      setSavingGeneral(false);
    }
  };

  const submitSpecial = async (e: React.FormEvent) => {
    e.preventDefault();
    const basePrice = parseNum(form.basePrice);
    const perKm = parseNum(form.perKm);
    const perMin = parseNum(form.perMin);
    if (!Number.isFinite(basePrice) || !Number.isFinite(perKm) || !Number.isFinite(perMin)) {
      flash(false, 'Prices must be valid numbers (up to 2 decimals)');
      return;
    }
    if (!form.endDate) {
      flash(false, 'End date is required');
      return;
    }
    const payload = {
      date: form.date,
      fromTime: form.fromTime,
      endDate: form.endDate,
      toTime: form.toTime,
      basePrice: Math.round(basePrice * 100) / 100,
      perKm: Math.round(perKm * 100) / 100,
      perMin: Math.round(perMin * 100) / 100,
      note: form.note || null
    };
    try {
      const url = form.id ? '/api/admin/pricing/special' : '/api/admin/pricing/special';
      const r = await fetch(url, {
        method: form.id ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form.id ? { id: form.id, ...payload } : payload)
      });
      const j = await r.json();
      if (j?.ok) {
        flash(true, form.id ? 'Period updated' : 'Period added');
        setForm(EMPTY_FORM);
        await load();
      } else {
        flash(false, j?.error || 'Failed to save period');
      }
    } catch (e) {
      flash(false, 'Failed to save period');
    }
  };

  const editRow = (row: SpecialPricingRow) => {
    setForm({
      id: row.id,
      date: fmtDate(row.date),
      fromTime: row.fromTime,
      endDate: row.endDate ? fmtDate(row.endDate) : fmtDate(row.date),
      toTime: row.toTime,
      basePrice: String(row.basePrice),
      perKm: String(row.perKm),
      perMin: String(row.perMin),
      note: row.note || ''
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const deleteRow = async (row: SpecialPricingRow) => {
    if (!window.confirm(`Delete pricing period on ${fmtDateDisplay(row.date)} (${row.fromTime}-${row.toTime})?`)) return;
    try {
      const r = await fetch(`/api/admin/pricing/special?id=${row.id}`, { method: 'DELETE' });
      const j = await r.json();
      if (j?.ok) {
        flash(true, 'Period deleted');
        await load();
      } else {
        flash(false, 'Failed to delete period');
      }
    } catch (e) {
      flash(false, 'Failed to delete period');
    }
  };

  const inputCls = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
  const labelCls = 'block text-xs font-semibold text-gray-600 mb-1';
  const field = (label: string, name: string, value: string | number, onChange?: (v: string) => void, type = 'text') => (
    <div>
      <label className={labelCls}>{label}</label>
      <input
        className={inputCls}
        name={name}
        type={type === 'number' ? 'text' : type}
        value={value}
        onChange={onChange ? (e) => onChange(e.target.value) : undefined}
        inputMode={type === 'number' ? 'decimal' : undefined}
        placeholder={type === 'number' ? '0.00' : undefined}
      />
    </div>
  );

  if (loading) {
    return (
      <div className="p-6">
        <div className="animate-pulse space-y-4">
          <div className="h-8 w-64 bg-gray-200 rounded" />
          <div className="h-40 bg-gray-100 rounded-xl" />
          <div className="h-40 bg-gray-100 rounded-xl" />
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-5xl">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-gray-900">Pricing</h1>
          <p className="text-sm text-gray-500">General tariffs and special price periods</p>
        </div>
        {message && (
          <div className={`text-sm px-3 py-1.5 rounded-lg ${message.ok ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>
            {message.text}
          </div>
        )}
      </div>

      {/* General tariffs */}
      <form onSubmit={saveGeneral} className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 md:p-5">
        <h2 className="font-semibold text-gray-900 mb-4">General tariffs (day / night)</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <div className="bg-blue-50/50 rounded-lg p-3 space-y-3">
            <div className="text-sm font-bold text-blue-800">Day (06:00-18:00)</div>
            {field('Start fare (DKK)', 'dayBase', gform.dayBase ?? '', (v) => setG('dayBase', v), 'number')}
            {field('Per km (DKK)', 'dayPerKm', gform.dayPerKm ?? '', (v) => setG('dayPerKm', v), 'number')}
            {field('Per minute (DKK)', 'dayPerMin', gform.dayPerMin ?? '', (v) => setG('dayPerMin', v), 'number')}
          </div>
          <div className="bg-indigo-50/50 rounded-lg p-3 space-y-3">
            <div className="text-sm font-bold text-indigo-800">Night & holidays (18:00-06:00)</div>
            {field('Start fare (DKK)', 'nightBase', gform.nightBase ?? '', (v) => setG('nightBase', v), 'number')}
            {field('Per km (DKK)', 'nightPerKm', gform.nightPerKm ?? '', (v) => setG('nightPerKm', v), 'number')}
            {field('Per minute (DKK)', 'nightPerMin', gform.nightPerMin ?? '', (v) => setG('nightPerMin', v), 'number')}
          </div>
          <div className="bg-gray-50 rounded-lg p-3 space-y-3">
            <div className="text-sm font-bold text-gray-700">Minimum fares</div>
            {field('Min immediate ride (DKK)', 'minImmediatePrice', gform.minImmediatePrice ?? '', (v) => setG('minImmediatePrice', v), 'number')}
            {field('Min scheduled ride (DKK)', 'minScheduledPrice', gform.minScheduledPrice ?? '', (v) => setG('minScheduledPrice', v), 'number')}
            <div className="pt-4">
              <button
                type="submit"
                disabled={savingGeneral}
                className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-semibold py-2 px-4 rounded-lg transition-colors"
              >
                {savingGeneral ? 'Saving...' : 'Save rates'}
              </button>
            </div>
          </div>
        </div>
      </form>

      {/* Special pricing periods */}
      <div className="bg-white rounded-xl shadow-sm border border-gray-200 p-4 md:p-5 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-gray-900">Special price periods</h2>
          <span className="text-xs text-gray-400">Only upcoming periods are shown</span>
        </div>

        {/* Add / edit form */}
        <form onSubmit={submitSpecial} className="bg-amber-50/60 border border-amber-200 rounded-lg p-4">
          <div className="text-sm font-bold text-amber-800 mb-3">{form.id ? 'Edit period' : 'Add new period'}</div>
          <div className="grid gap-3 md:grid-cols-4">
            {field('Start date', 'date', form.date, (v) => setForm({ ...form, date: v }), 'date')}
            {field('Start time (HH:mm)', 'fromTime', form.fromTime, (v) => setForm({ ...form, fromTime: v }), 'time')}
            {field('End date', 'endDate', form.endDate, (v) => setForm({ ...form, endDate: v }), 'date')}
            {field('End time (HH:mm)', 'toTime', form.toTime, (v) => setForm({ ...form, toTime: v }), 'time')}
            {field('Start fare', 'basePrice', form.basePrice, (v) => setForm({ ...form, basePrice: v }), 'number')}
            {field('Per km', 'perKm', form.perKm, (v) => setForm({ ...form, perKm: v }), 'number')}
            {field('Per min', 'perMin', form.perMin, (v) => setForm({ ...form, perMin: v }), 'number')}
            <div>
              <label className={labelCls}>Note</label>
              <input
                className={inputCls}
                value={form.note}
                placeholder="e.g. New Year"
                onChange={(e) => setForm({ ...form, note: e.target.value })}
              />
            </div>
          </div>
          <p className="text-xs text-amber-700 mt-2">
            A period can span midnight — set the end date to the next day if it does. The end date/time must be after the start date/time.
          </p>
          <div className="flex gap-2 mt-3">
            <button
              type="submit"
              className="bg-amber-600 hover:bg-amber-700 text-white font-semibold py-2 px-5 rounded-lg transition-colors"
            >
              {form.id ? 'Update period' : 'Add period'}
            </button>
            {form.id && (
              <button
                type="button"
                onClick={() => setForm(EMPTY_FORM)}
                className="bg-gray-200 hover:bg-gray-300 text-gray-700 font-semibold py-2 px-5 rounded-lg transition-colors"
              >
                Cancel
              </button>
            )}
          </div>
        </form>

        {/* Table */}
        {specials.length === 0 ? (
          <div className="text-sm text-gray-500 text-center py-6 border border-dashed border-gray-200 rounded-lg">
            No upcoming special price periods
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-gray-500 border-b border-gray-200">
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Time</th>
                  <th className="py-2 pr-3">Start fare</th>
                  <th className="py-2 pr-3">Per km</th>
                  <th className="py-2 pr-3">Per min</th>
                  <th className="py-2 pr-3">Note</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {specials.map((row) => {
                  const endDiffers = row.endDate && fmtDate(row.endDate) !== fmtDate(row.date);
                  return (
                  <tr key={row.id} className="border-b border-gray-100 hover:bg-gray-50">
                    <td className="py-2 pr-3 font-medium text-gray-800">
                      {fmtDateDisplay(row.date)}
                      {endDiffers && row.endDate && (
                        <div className="text-xs text-gray-400">→ {fmtDateDisplay(row.endDate)}</div>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-gray-600">
                      {row.fromTime} - {row.toTime}
                      {endDiffers && <span className="text-xs text-amber-600 ml-1">(overnight)</span>}
                    </td>
                    <td className="py-2 pr-3 text-gray-600">{row.basePrice}</td>
                    <td className="py-2 pr-3 text-gray-600">{row.perKm}</td>
                    <td className="py-2 pr-3 text-gray-600">{row.perMin}</td>
                    <td className="py-2 pr-3 text-gray-500">{row.note || '—'}</td>
                    <td className="py-2 text-right whitespace-nowrap">
                      <button onClick={() => editRow(row)} className="text-blue-600 hover:text-blue-800 font-medium mr-3">Edit</button>
                      <button onClick={() => deleteRow(row)} className="text-red-600 hover:text-red-800 font-medium">Delete</button>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
