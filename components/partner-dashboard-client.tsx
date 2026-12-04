"use client";
import { useState, useEffect, useCallback, useMemo } from 'react';
import { makeT, readClientLang, type SiteLang, type TranslateFn } from '@/lib/site-dictionary';
import {
  Car,
  ClipboardList,
  LayoutDashboard,
  Users,
  Building2,
  Plus,
  Send,
  KeyRound,
  BarChart3,
  Download,
  CalendarClock,
  Bell,
  Wallet,
} from 'lucide-react';

type Tab = 'overview' | 'drivers' | 'vehicles' | 'shifts' | 'reports' | 'requests' | 'notifications' | 'payouts' | 'profile';

const REQUEST_TYPES: { value: string; labelKey: string }[] = [
  { value: 'add_driver', labelKey: 'partner.requests.types.addDriver' },
  { value: 'update_driver', labelKey: 'partner.requests.types.updateDriver' },
  { value: 'add_vehicle', labelKey: 'partner.requests.types.addVehicle' },
  { value: 'update_vehicle', labelKey: 'partner.requests.types.updateVehicle' },
  { value: 'company_update', labelKey: 'partner.requests.types.companyUpdate' },
  { value: 'other', labelKey: 'partner.requests.types.other' },
];

const STATUS_BADGE: Record<string, { labelKey: string; cls: string }> = {
  PENDING: { labelKey: 'partner.requests.inProcessing', cls: 'bg-amber-100 text-amber-700' },
  COMPLETED: { labelKey: 'partner.requests.completed', cls: 'bg-green-100 text-green-800' },
  REJECTED: { labelKey: 'partner.requests.rejected', cls: 'bg-red-100 text-red-800' },
};

export default function PartnerDashboardClient({ partner, company }: { partner: any; company: any }) {
  const [tab, setTab] = useState<Tab>('overview');
  const [lang, setLang] = useState<SiteLang>('dk');

  useEffect(() => { setLang(readClientLang()); }, []);

  const t = makeT(lang);

  return (
    <div className="min-h-screen pt-20 pb-12 bg-slate-50">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-slate-800">{t('partner.title')}</h1>
          <p className="text-slate-600">{t('partner.welcome')} {partner.comName}</p>
        </div>

        <div className="flex flex-col lg:flex-row gap-6 items-start">
          {/* Sidebar */}
          <aside className="w-full lg:w-64">
            <nav className="bg-white border border-slate-200 rounded-2xl shadow-sm divide-y divide-slate-100">
              <TabButton icon={LayoutDashboard} label={t('partner.tab.overview')} active={tab === 'overview'} onClick={() => setTab('overview')} />
              <TabButton icon={Users} label={t('partner.tab.drivers')} active={tab === 'drivers'} onClick={() => setTab('drivers')} />
              <TabButton icon={Car} label={t('partner.tab.vehicles')} active={tab === 'vehicles'} onClick={() => setTab('vehicles')} />
              <TabButton icon={CalendarClock} label={t('partner.tab.shifts')} active={tab === 'shifts'} onClick={() => setTab('shifts')} />
              <TabButton icon={BarChart3} label={t('partner.tab.reports')} active={tab === 'reports'} onClick={() => setTab('reports')} />
              <TabButton icon={ClipboardList} label={t('partner.tab.requests')} active={tab === 'requests'} onClick={() => setTab('requests')} />
              <TabButton icon={Wallet} label={t('partner.tab.payouts')} active={tab === 'payouts'} onClick={() => setTab('payouts')} />
              <TabButton icon={Bell} label={t('partner.tab.notifications')} active={tab === 'notifications'} onClick={() => setTab('notifications')} />
              <TabButton icon={Building2} label={t('partner.tab.profile')} active={tab === 'profile'} onClick={() => setTab('profile')} />
            </nav>
          </aside>

          {/* Content */}
          <div className="flex-1">
            {tab === 'overview' && <OverviewTab t={t} />}
            {tab === 'drivers' && <DriversTab t={t} />}
            {tab === 'vehicles' && <VehiclesTab t={t} />}
            {tab === 'shifts' && <ShiftsTab t={t} />}
            {tab === 'reports' && <ReportsTab t={t} commissionRate={partner.commissionRate} />}
            {tab === 'requests' && <RequestsTab t={t} />}
            {tab === 'payouts' && <PayoutsTab t={t} partner={partner} company={company} />}
            {tab === 'notifications' && <NotificationsTab t={t} />}
            {tab === 'profile' && <ProfileTab t={t} partner={partner} />}
          </div>
        </div>
      </div>
    </div>
  );
}

function TabButton({ icon: Icon, label, active, onClick }: { icon: any; label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-2 px-4 py-3 text-sm font-medium transition-colors ${
        active ? 'bg-amber-400 text-slate-950' : 'text-slate-700 hover:bg-slate-50'
      }`}
    >
      <Icon size={18} />
      {label}
    </button>
  );
}

/* ===================== Overview ===================== */
function OverviewTab({ t }: { t: TranslateFn }) {
  const [stats, setStats] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/partner/overview')
      .then((r) => r.json())
      .then((d) => setStats(d.stats))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <Spinner />;

  const cards = [
    { label: t('partner.overview.totalDrivers'), value: stats?.driversTotal ?? 0 },
    { label: t('partner.overview.onlineDrivers'), value: stats?.driversOnline ?? 0 },
    { label: t('partner.overview.vehicles'), value: stats?.vehiclesTotal ?? 0 },
    { label: t('partner.overview.completedToday'), value: stats?.completedToday ?? 0 },
    { label: t('partner.overview.pendingRequests'), value: stats?.pendingRequests ?? 0 },
  ];

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map((c) => (
        <div key={c.label} className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
          <div className="text-3xl font-bold text-slate-900">{c.value}</div>
          <div className="mt-1 text-sm text-slate-500">{c.label}</div>
        </div>
      ))}
    </div>
  );
}

/* ===================== Drivers ===================== */
function DriversTab({ t }: { t: TranslateFn }) {
  const [drivers, setDrivers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<any>(null);

  const load = useCallback(() => {
    fetch('/api/partner/drivers')
      .then((r) => r.json())
      .then((d) => setDrivers(d.drivers || []))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const resetPassword = async (driver: any) => {
    const newPassword = window.prompt(`New password for ${driver.drFname} ${driver.drLname} (min 6 characters):`);
    if (!newPassword) return;
    const res = await fetch(`/api/partner/drivers/${driver.id}/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ newPassword }),
    });
    const j = await res.json();
    if (j.ok) alert(t('partner.drivers.passwordUpdated'));
    else alert(j.error || t('partner.drivers.passwordFailed'));
  };

  if (loading) return <Spinner />;

  if (drivers.length === 0) {
    return <EmptyCard text={t('partner.drivers.noDrivers')} />;
  }

  return (
    <>
      <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-left text-slate-600">
            <tr>
              <th className="px-4 py-3 font-medium">{t('partner.drivers.name')}</th>
              <th className="px-4 py-3 font-medium">{t('partner.drivers.phone')}</th>
              <th className="px-4 py-3 font-medium">{t('partner.drivers.status')}</th>
              <th className="px-4 py-3 font-medium">{t('partner.drivers.rating')}</th>
              <th className="px-4 py-3 font-medium">{t('partner.drivers.accepted')}</th>
              <th className="px-4 py-3 font-medium text-right">{t('partner.drivers.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {drivers.map((d) => (
              <tr key={d.id} onClick={() => setSelected(d)} className="cursor-pointer hover:bg-amber-50 transition-colors">
                <td className="px-4 py-3 font-medium text-slate-900">{d.drFname} {d.drLname}</td>
                <td className="px-4 py-3 text-slate-600">{d.drPhone}</td>
                <td className="px-4 py-3">
                  <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
                    d.isActive ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'
                  }`}>
                    {d.isActive ? (d.isOnline ? t('partner.drivers.online') : t('partner.drivers.active')) : t('partner.drivers.inactive')}
                  </span>
                </td>
                <td className="px-4 py-3 text-slate-600">{Number(d.rating).toFixed(2)}</td>
                <td className="px-4 py-3 text-slate-600">{d.acceptedRides}</td>
                <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={() => resetPassword(d)}
                    className="inline-flex items-center gap-1 px-3 py-1 text-xs font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                  >
                    <KeyRound size={14} />
                    {t('partner.drivers.resetPassword')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onClick={() => setSelected(null)}>
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4 mb-5">
              <div className="flex items-center gap-3">
                {selected.drPhoto ? (
                  <img src={selected.drPhoto} alt="" className="h-14 w-14 rounded-full object-cover" />
                ) : (
                  <div className="h-14 w-14 rounded-full bg-slate-100 flex items-center justify-center text-slate-400">
                    <Users size={24} />
                  </div>
                )}
                <div>
                  <h3 className="text-lg font-bold text-slate-900">{selected.drFname} {selected.drLname}</h3>
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${selected.isActive ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}`}>
                    {selected.isActive ? (selected.isOnline ? t('partner.drivers.online') : t('partner.drivers.active')) : t('partner.drivers.inactive')}
                  </span>
                </div>
              </div>
              <button onClick={() => setSelected(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">×</button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm">
              <DetailRow label={t('partner.drivers.phone')} value={selected.drPhone || '—'} />
              <DetailRow label={t('partner.drivers.email')} value={selected.drEmail || '—'} />
              <DetailRow label={t('partner.drivers.address')} value={selected.drAddress || '—'} />
              <DetailRow label={t('partner.drivers.licence')} value={selected.licenceNr || '—'} />
              <DetailRow label={t('partner.drivers.driverCard')} value={selected.drCard || '—'} />
              <DetailRow label={t('partner.drivers.vehicle')} value={selected.car || '—'} />
              <DetailRow label={t('partner.drivers.rating')} value={Number(selected.rating).toFixed(2)} />
              <DetailRow label={t('partner.drivers.acceptedRejected')} value={`${selected.acceptedRides} / ${selected.rejectedRides}`} />
              <DetailRow label={t('partner.drivers.acceptedStreak')} value={selected.acceptedStreak ?? 0} />
              <DetailRow label={t('partner.drivers.currentRide')} value={selected.currentRideId ? `#${selected.currentRideId}` : '—'} />
            </div>

            <button
              onClick={() => resetPassword(selected)}
              className="mt-6 inline-flex items-center gap-2 w-full justify-center rounded-2xl bg-amber-400 px-5 py-3 font-semibold text-slate-950 hover:bg-amber-300"
            >
              <KeyRound size={16} />
              {t('partner.drivers.resetPassword')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

/* ===================== Vehicles ===================== */
function VehiclesTab({ t }: { t: TranslateFn }) {
  const [vehicles, setVehicles] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetch('/api/partner/vehicles')
      .then((r) => r.json())
      .then((d) => setVehicles(d.vehicles || []))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <Spinner />;

  if (vehicles.length === 0) return <EmptyCard text={t('partner.vehicles.noVehicles')} />;

  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {vehicles.map((v) => (
        <div key={v.id} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
          <div className="flex items-center gap-3 mb-3">
            <div className="h-10 w-10 rounded-xl bg-amber-400/15 text-amber-600 flex items-center justify-center">
              <Car size={20} />
            </div>
            <div>
              <div className="font-semibold text-slate-900">{v.make} {v.model}</div>
              <div className="text-xs text-slate-500">{v.regNumber}</div>
            </div>
          </div>
          <div className="grid gap-1 text-sm text-slate-600">
            {v.year && <div><span className="text-slate-400">{t('partner.vehicles.year')}:</span> {v.year}</div>}
            {v.seats && <div><span className="text-slate-400">{t('partner.vehicles.seats')}:</span> {v.seats}</div>}
            {v.color && <div><span className="text-slate-400">{t('partner.vehicles.color')}:</span> {v.color}</div>}
            {v.taxiPermitNumber && <div><span className="text-slate-400">{t('partner.vehicles.permit')}:</span> {v.taxiPermitNumber}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ===================== Requests ===================== */
function RequestsTab({ t }: { t: TranslateFn }) {
  const [requests, setRequests] = useState<any[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'PENDING' | 'ALL' | 'COMPLETED' | 'REJECTED'>('PENDING');
  const [form, setForm] = useState({ type: 'add_driver', subject: '', message: '' });
  const [sending, setSending] = useState(false);
  const [msg, setMsg] = useState('');

  const load = useCallback(() => {
    const q = filter === 'ALL' ? '' : `?status=${filter}`;
    fetch(`/api/partner/requests${q}`)
      .then((r) => r.json())
      .then((d) => {
        setRequests(d.requests || []);
        setPendingCount(d.pendingCount || 0);
      })
      .finally(() => setLoading(false));
  }, [filter]);

  useEffect(() => { load(); }, [load]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    if (!form.subject.trim() || !form.message.trim()) {
      setMsg(t('partner.requests.subjectRequired'));
      return;
    }
    setSending(true);
    try {
      const res = await fetch('/api/partner/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const j = await res.json();
      if (j.ok) {
        setMsg(t('partner.requests.sent'));
        setForm({ type: 'add_driver', subject: '', message: '' });
        load();
      } else {
        setMsg(j.error || t('partner.requests.failed'));
      }
    } finally {
      setSending(false);
    }
  };

  const filters = [
    { key: 'PENDING', label: t('partner.requests.inProcessing') },
    { key: 'ALL', label: t('partner.requests.all') },
    { key: 'COMPLETED', label: t('partner.requests.completed') },
    { key: 'REJECTED', label: t('partner.requests.rejected') },
  ] as const;

  return (
    <div className="grid gap-6">
      {/* Send form */}
      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4 flex items-center gap-2">
          <Send size={18} /> {t('partner.requests.sendTitle')}
        </h2>
        <form onSubmit={submit} className="grid gap-3">
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.requests.type')}</span>
            <select
              className="border border-slate-300 rounded-xl px-4 py-2.5"
              value={form.type}
              onChange={(e) => setForm({ ...form, type: e.target.value })}
            >
              {REQUEST_TYPES.map((rt) => (
                <option key={rt.value} value={rt.value}>{t(rt.labelKey)}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.requests.subject')}</span>
            <input
              className="border border-slate-300 rounded-xl px-4 py-2.5"
              value={form.subject}
              onChange={(e) => setForm({ ...form, subject: e.target.value })}
              placeholder="Short subject"
            />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.requests.details')}</span>
            <textarea
              className="border border-slate-300 rounded-xl px-4 py-2.5 min-h-[100px]"
              value={form.message}
              onChange={(e) => setForm({ ...form, message: e.target.value })}
              placeholder="Describe what you need (e.g. add a driver with name, phone, licence...)"
            />
          </label>
          <button
            disabled={sending}
            className="inline-flex items-center justify-center gap-2 w-fit rounded-2xl bg-amber-400 px-5 py-2.5 font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
          >
            <Plus size={16} />
            {sending ? t('partner.requests.sending') : t('partner.requests.sendRequest')}
          </button>
          {msg && <p className="text-sm text-slate-600">{msg}</p>}
        </form>
      </div>

      {/* Sent requests */}
      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-slate-900">{t('partner.requests.sentTitle')}</h2>
          {pendingCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[24px] h-6 px-2 rounded-full bg-amber-400 text-slate-950 text-xs font-bold">
              {pendingCount}
            </span>
          )}
        </div>

        <div className="flex gap-2 mb-4">
          {filters.map((f) => (
            <button
              key={f.key}
              onClick={() => setFilter(f.key)}
              className={`px-3 py-1 text-sm rounded-lg transition-colors ${
                filter === f.key ? 'bg-amber-400 text-slate-950' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {loading ? (
          <Spinner />
        ) : requests.length === 0 ? (
          <EmptyCard text={t('partner.requests.noRequests')} />
        ) : (
          <div className="grid gap-3">
            {requests.map((r) => (
              <div key={r.id} className="border border-slate-200 rounded-xl p-4">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-slate-900">#{r.id}</span>
                      <span className="text-sm text-slate-600">{r.subject}</span>
                    </div>
                    <div className="mt-1 text-xs text-slate-400">
                      {new Date(r.createdAt).toLocaleString()} · {t(REQUEST_TYPES.find((rt) => rt.value === r.type)?.labelKey || r.type)}
                    </div>
                  </div>
                  <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${STATUS_BADGE[r.status]?.cls || ''}`}>
                    {t(STATUS_BADGE[r.status]?.labelKey || r.status)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ===================== Profile ===================== */
function ProfileTab({ t, partner }: { t: TranslateFn; partner: any }) {
  const [form, setForm] = useState({
    contactPerson: partner.contactPerson || '',
    comAddress: partner.comAddress || '',
    comPhone: partner.comPhone || '',
    comEmail: partner.comEmail || '',
  });
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [pwSaving, setPwSaving] = useState(false);

  const input =
    'w-full rounded-xl border border-slate-300 px-4 py-2.5 text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-400';

  const saveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMsg('');
    setErr('');
    try {
      const res = await fetch('/api/partner/company', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const j = await res.json();
      if (j.ok) setMsg(t('partner.profile.updated'));
      else setErr(j.error || 'Failed to update');
    } catch {
      setErr(t('partner.profile.failed'));
    } finally {
      setSaving(false);
    }
  };

  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwMsg('');
    setPwErr('');
    if (newPw.length < 6) {
      setPwErr(t('partner.profile.minChars'));
      return;
    }
    setPwSaving(true);
    try {
      const res = await fetch('/api/partner/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw }),
      });
      const j = await res.json();
      if (j.ok) {
        setPwMsg(t('partner.profile.passwordUpdated'));
        setCurrentPw('');
        setNewPw('');
      } else {
        setPwErr(j.error === 'incorrect' ? t('partner.profile.currentIncorrect') : j.error || 'Failed to update');
      }
    } catch {
      setPwErr('Failed to update');
    } finally {
      setPwSaving(false);
    }
  };

  return (
    <div className="grid gap-6">
      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4">{t('partner.profile.company')}</h2>
        <div className="grid gap-3 max-w-lg">
          <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
            <span className="text-slate-500">{t('partner.profile.companyName')}</span>
            <span className="font-medium text-slate-900 text-right">{partner.comName}</span>
          </div>
          <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
            <span className="text-slate-500">{t('partner.profile.commissionRate')}</span>
            <span className="font-medium text-slate-900 text-right">{partner.commissionRate}%</span>
          </div>
          <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
            <span className="text-slate-500">{t('partner.profile.contract')}</span>
            <span className="font-medium text-slate-900 text-right">{partner.contractSigned ? t('partner.profile.signed') : t('partner.profile.notSigned')}</span>
          </div>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4">{t('partner.profile.contactInfo')}</h2>
        <form onSubmit={saveContact} className="grid gap-3 max-w-lg">
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.contactPerson')}</span>
            <input className={input} value={form.contactPerson} onChange={(e) => setForm({ ...form, contactPerson: e.target.value })} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.address')}</span>
            <input className={input} value={form.comAddress} onChange={(e) => setForm({ ...form, comAddress: e.target.value })} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.phone')}</span>
            <input className={input} value={form.comPhone} onChange={(e) => setForm({ ...form, comPhone: e.target.value })} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.email')}</span>
            <input type="email" className={input} value={form.comEmail} onChange={(e) => setForm({ ...form, comEmail: e.target.value })} />
          </label>
          <button disabled={saving} className="w-fit rounded-2xl bg-amber-400 px-5 py-2.5 font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50">
            {saving ? t('partner.profile.saving') : t('partner.profile.save')}
          </button>
          {msg && <p className="text-sm text-green-600">{msg}</p>}
          {err && <p className="text-sm text-red-600">{err}</p>}
        </form>
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4">{t('partner.profile.changePassword')}</h2>
        <form onSubmit={changePassword} className="grid gap-3 max-w-lg">
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.currentPassword')}</span>
            <input type="password" className={input} value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-slate-600">{t('partner.profile.newPassword')}</span>
            <input type="password" className={input} value={newPw} onChange={(e) => setNewPw(e.target.value)} required />
          </label>
          <button disabled={pwSaving} className="w-fit rounded-2xl bg-amber-400 px-5 py-2.5 font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50">
            {pwSaving ? t('partner.profile.updating') : t('partner.profile.updatePassword')}
          </button>
          {pwMsg && <p className="text-sm text-green-600">{pwMsg}</p>}
          {pwErr && <p className="text-sm text-red-600">{pwErr}</p>}
        </form>
      </div>
    </div>
  );
}

/* ===================== Reports ===================== */
function ReportsTab({ t, commissionRate }: { t: TranslateFn; commissionRate: number }) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState<'current' | 'previous' | 'custom'>('current');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [nameSort, setNameSort] = useState<'asc' | 'desc' | null>(null);
  const [selectedDriverId, setSelectedDriverId] = useState<number | 'all'>('all');

  const load = useCallback(() => {
    const r = computeRange(period, customFrom, customTo);
    const params = new URLSearchParams();
    if (r.from) params.set('from', r.from);
    if (r.to) params.set('to', r.to);
    fetch(`/api/partner/reports?${params.toString()}`)
      .then((res) => res.json())
      .then((d) => setData(d))
      .finally(() => setLoading(false));
  }, [period, customFrom, customTo]);

  useEffect(() => { load(); }, [load]);

  const toggleNameSort = () => setNameSort((prev) => (prev === 'asc' ? 'desc' : 'asc'));

  const sortedRides = useMemo(() => {
    let rides = [...(data?.rides || [])];
    if (selectedDriverId !== 'all') {
      rides = rides.filter((r: any) => Number(r.driverId) === Number(selectedDriverId));
    }
    if (nameSort) {
      rides.sort((a: any, b: any) =>
        nameSort === 'asc'
          ? a.driverName.localeCompare(b.driverName)
          : b.driverName.localeCompare(a.driverName)
      );
    }
    return rides;
  }, [data?.rides, selectedDriverId, nameSort]);

  const summary = useMemo(() => {
    const totalEarnings = sortedRides.reduce((s, r: any) => s + (Number(r.price) || 0), 0);
    const commission = totalEarnings * (commissionRate / 100);
    return {
      totalRides: sortedRides.length,
      totalEarnings: Math.round(totalEarnings * 100) / 100,
      commission: Math.round(commission * 100) / 100,
      net: Math.round((totalEarnings - commission) * 100) / 100,
    };
  }, [sortedRides, commissionRate]);

  const exportRides = async () => {
    if (!sortedRides.length) return;
    await downloadExcel(
      'rides-report.xlsx',
      sortedRides.map((r: any) => ({
        'Ride ID': r.id,
        Driver: r.driverName,
        Pickup: r.pickupAddress,
        Dropoff: r.dropoffAddress,
        'Price (DKK)': r.price,
        'Distance (km)': r.distanceKm ?? '',
        Date: new Date(r.createdAt).toLocaleString(),
      }))
    );
  };

  const exportPerDriver = async () => {
    if (!data?.perDriver?.length) return;
    await downloadExcel(
      'driver-earnings.xlsx',
      data.perDriver.map((d: any) => ({
        Driver: d.driverName,
        Rides: d.rides,
        'Earnings (DKK)': d.earnings,
      }))
    );
  };

  if (loading) return <Spinner />;

  const cards = [
    { label: t('partner.reports.completedRides'), value: summary.totalRides },
    { label: t('partner.reports.grossEarnings'), value: `${summary.totalEarnings.toFixed(2)} DKK` },
    { label: `${t('partner.reports.commission')} (${commissionRate}%)`, value: `${summary.commission.toFixed(2)} DKK` },
    { label: t('partner.reports.netEarnings'), value: `${summary.net.toFixed(2)} DKK` },
  ];

  return (
    <div className="grid gap-6">
      <div className="flex items-center gap-3 flex-wrap">
        <PeriodFilter t={t} period={period} setPeriod={setPeriod} customFrom={customFrom} setCustomFrom={setCustomFrom} customTo={customTo} setCustomTo={setCustomTo} />
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-slate-500">{t('partner.reports.driver')}</span>
          <select
            value={selectedDriverId}
            onChange={(e) => setSelectedDriverId(e.target.value === 'all' ? 'all' : Number(e.target.value))}
            className="border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-400 min-w-[180px]"
          >
            <option value='all'>{t('partner.reports.allDrivers')}</option>
            {(data?.perDriver || []).map((d: any) => (
              <option key={d.driverId} value={d.driverId}>{d.driverName}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {cards.map((c) => (
          <div key={c.label} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-sm">
            <div className="text-2xl font-bold text-slate-900">{c.value}</div>
            <div className="mt-1 text-xs text-slate-500">{c.label}</div>
          </div>
        ))}
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-slate-900">{t('partner.reports.earningsByDriver')}</h2>
          <button
            onClick={exportPerDriver}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
          >
            <Download size={14} />{t('partner.reports.exportExcel')}
          </button>
        </div>
        {data?.perDriver?.length ? (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="px-4 py-2.5 font-medium">{t('partner.shifts.driver')}</th>
                <th className="px-4 py-2.5 font-medium">Rides</th>
                <th className="px-4 py-2.5 font-medium text-right">Earnings</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {data.perDriver.map((d: any) => (
                <tr key={d.driverId}>
                  <td className="px-4 py-2.5 font-medium text-slate-900">{d.driverName}</td>
                  <td className="px-4 py-2.5 text-slate-600">{d.rides}</td>
                  <td className="px-4 py-2.5 text-slate-900 text-right">{d.earnings.toFixed(2)} DKK</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <EmptyCard text={t('partner.reports.noCompletedRides')} />
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-slate-900">{t('partner.reports.recentRides')}</h2>
          <button
            onClick={exportRides}
            className="inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
          >
            <Download size={14} />{t('partner.reports.exportExcel')}
          </button>
        </div>
        {sortedRides.length ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-600">
                <tr>
                  <th className="px-4 py-2.5 font-medium">#</th>
                  <th className="px-4 py-2.5 font-medium">
                    <button onClick={toggleNameSort} className="inline-flex items-center gap-1 hover:text-slate-900">
                      {t('partner.reports.driver')}{nameSort === 'asc' ? ' ↑' : nameSort === 'desc' ? ' ↓' : ' ⇅'}
                    </button>
                  </th>
                  <th className="px-4 py-2.5 font-medium">{t('partner.reports.route')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('partner.reports.paymentMethod')}</th>
                  <th className="px-4 py-2.5 font-medium text-right">{t('partner.reports.price')}</th>
                  <th className="px-4 py-2.5 font-medium">{t('partner.shifts.date')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRides.map((r: any) => (
                  <tr key={r.id}>
                    <td className="px-4 py-2.5 text-slate-500">{r.id}</td>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{r.driverName}</td>
                    <td className="px-4 py-2.5 text-slate-600 max-w-[280px] truncate">{r.pickupAddress} → {r.dropoffAddress}</td>
                    <td className="px-4 py-2.5">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${r.paymentMethod === 'cash' || r.paymentMethod === 'meter' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'}`}>
                        {r.paymentMethod === 'cash' || r.paymentMethod === 'meter' ? t('partner.reports.inCar') : t('partner.reports.app')}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-slate-900 text-right">{r.price.toFixed(2)} DKK</td>
                    <td className="px-4 py-2.5 text-slate-500">{new Date(r.createdAt).toLocaleDateString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyCard text={t('partner.reports.noRides')} />
        )}
      </div>
    </div>
  );
}

/* ===================== Shifts ===================== */
function ShiftsTab({ t }: { t: TranslateFn }) {
  const [shifts, setShifts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [period, setPeriod] = useState<'current' | 'previous' | 'custom'>('current');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [selected, setSelected] = useState<any>(null);

  const load = useCallback(() => {
    const r = computeRange(period, customFrom, customTo);
    const params = new URLSearchParams();
    if (r.from) params.set('from', r.from);
    if (r.to) params.set('to', r.to);
    fetch(`/api/partner/shifts?${params.toString()}`)
      .then((res) => res.json())
      .then((d) => setShifts(d.shifts || []))
      .finally(() => setLoading(false));
  }, [period, customFrom, customTo]);

  useEffect(() => { load(); }, [load]);

  const fmt = (v: any) => (v ? new Date(v).toLocaleString() : '—');

  const exportShift = async (s: any) => {
    await downloadExcel(`shift-${s.id}.xlsx`, [
      {
        'Shift ID': s.id,
        Driver: `${s.driver?.drFname || ''} ${s.driver?.drLname || ''}`.trim(),
        Date: new Date(s.date).toLocaleDateString(),
        Start: fmt(s.startVagt),
        End: fmt(s.endVagt),
        Hours: s.workTime != null ? Number(s.workTime).toFixed(1) : '',
        'Hourly salary': s.hourSalary != null ? Number(s.hourSalary).toFixed(2) : '',
        Salary: s.salary != null ? Number(s.salary).toFixed(2) : '',
        'Start KM': s.startKM ?? '',
        'End KM': s.endKM ?? '',
        'KM difference': s.deffKM ?? '',
      },
    ]);
  };

  return (
    <div className="grid gap-4">
      <PeriodFilter t={t} period={period} setPeriod={setPeriod} customFrom={customFrom} setCustomFrom={setCustomFrom} customTo={customTo} setCustomTo={setCustomTo} />

      {loading ? (
        <Spinner />
      ) : shifts.length === 0 ? (
        <EmptyCard text={t('partner.shifts.noShifts')} />
      ) : (
        <div className="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-600">
              <tr>
                <th className="px-4 py-3 font-medium">{t('partner.shifts.driver')}</th>
                <th className="px-4 py-3 font-medium">{t('partner.shifts.date')}</th>
                <th className="px-4 py-3 font-medium">{t('partner.shifts.start')}</th>
                <th className="px-4 py-3 font-medium">{t('partner.shifts.end')}</th>
                <th className="px-4 py-3 font-medium text-right">{t('partner.shifts.hours')}</th>
                <th className="px-4 py-3 font-medium text-right">{t('partner.shifts.salary')}</th>
                <th className="px-4 py-3 font-medium text-right">{t('partner.shifts.cash')}</th>
                <th className="px-4 py-3 font-medium text-right">{t('partner.shifts.net')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {shifts.map((s) => (
                <tr
                  key={s.id}
                  onClick={() => setSelected(s)}
                  className="cursor-pointer hover:bg-amber-50 transition-colors"
                >
                  <td className="px-4 py-3 font-medium text-slate-900">{s.driver?.drFname} {s.driver?.drLname}</td>
                  <td className="px-4 py-3 text-slate-600">{new Date(s.date).toLocaleDateString()}</td>
                  <td className="px-4 py-3 text-slate-600">{fmt(s.startVagt)}</td>
                  <td className="px-4 py-3 text-slate-600">{fmt(s.endVagt)}</td>
                  <td className="px-4 py-3 text-slate-900 text-right">{s.workTime != null ? Number(s.workTime).toFixed(1) : '—'}</td>
                  <td className="px-4 py-3 text-slate-900 text-right">{Number(s.salary).toFixed(2)} DKK</td>
                  <td className="px-4 py-3 text-slate-900 text-right">-{Number(s.cashAmount || 0).toFixed(2)} DKK</td>
                  <td className="px-4 py-3 text-slate-900 text-right font-semibold">{Number(s.netAmount || 0).toFixed(2)} DKK</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onClick={() => setSelected(null)}>
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-4 mb-5">
              <div>
                <h3 className="text-lg font-bold text-slate-900">
                  {selected.driver?.drFname} {selected.driver?.drLname}
                </h3>
                <p className="text-sm text-slate-500">Shift #{selected.id}</p>
              </div>
              <button onClick={() => setSelected(null)} className="text-slate-400 hover:text-slate-600 text-xl leading-none">×</button>
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm">
              <DetailRow label={t('partner.shifts.date')} value={new Date(selected.date).toLocaleDateString()} />
              <DetailRow label={t('partner.shifts.start')} value={fmt(selected.startVagt)} />
              <DetailRow label={t('partner.shifts.end')} value={fmt(selected.endVagt)} />
              <DetailRow label={t('partner.shifts.hours')} value={selected.workTime != null ? Number(selected.workTime).toFixed(1) : '—'} />
              <DetailRow label={t('partner.shifts.hourlySalary')} value={selected.hourSalary != null ? `${Number(selected.hourSalary).toFixed(2)} DKK` : '—'} />
              <DetailRow label={t('partner.shifts.salary')} value={`${Number(selected.salary).toFixed(2)} DKK`} />
              <DetailRow label={t('partner.shifts.cash')} value={`-${Number(selected.cashAmount || 0).toFixed(2)} DKK`} />
              <DetailRow label={t('partner.shifts.net')} value={`${Number(selected.netAmount || 0).toFixed(2)} DKK`} />
              <DetailRow label={t('partner.shifts.startKm')} value={selected.startKM ?? '—'} />
              <DetailRow label={t('partner.shifts.endKm')} value={selected.endKM ?? '—'} />
              <DetailRow label={t('partner.shifts.kmDiff')} value={selected.deffKM ?? '—'} />
            </div>

            <button
              onClick={() => exportShift(selected)}
              className="mt-6 inline-flex items-center gap-2 w-full justify-center rounded-2xl bg-amber-400 px-5 py-3 font-semibold text-slate-950 hover:bg-amber-300"
            >
              <Download size={16} />
              {t('partner.shifts.downloadExcel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-slate-50 px-3 py-2">
      <div className="text-xs text-slate-500">{label}</div>
      <div className="font-medium text-slate-900">{value}</div>
    </div>
  );
}

/* ===================== Notifications ===================== */
function NotificationsTab({ t }: { t: TranslateFn }) {
  const [notifications, setNotifications] = useState<any[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    fetch('/api/partner/notifications')
      .then((r) => r.json())
      .then((d) => {
        setNotifications(d.notifications || []);
        setUnreadCount(d.unreadCount || 0);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const markAllRead = async () => {
    await fetch('/api/partner/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    load();
  };

  const markRead = async (id: number) => {
    await fetch('/api/partner/notifications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id }),
    });
    load();
  };

  if (loading) return <Spinner />;

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
          Notifications
          {unreadCount > 0 && (
            <span className="inline-flex items-center justify-center min-w-[24px] h-6 px-2 rounded-full bg-amber-400 text-slate-950 text-xs font-bold">
              {unreadCount}
            </span>
          )}
        </h2>
        {unreadCount > 0 && (
          <button onClick={markAllRead} className="text-sm text-amber-600 hover:text-amber-700 font-medium">
            Mark all as read
          </button>
        )}
      </div>

      {notifications.length === 0 ? (
        <EmptyCard text={t('partner.notifications.noNotifications')} />
      ) : (
        <div className="grid gap-3">
          {notifications.map((n) => (
            <button
              key={n.id}
              onClick={() => !n.isRead && markRead(n.id)}
              className={`text-left border rounded-xl p-4 ${n.isRead ? 'bg-white border-slate-200' : 'bg-amber-50 border-amber-200'}`}
            >
              <div className="flex items-center justify-between gap-3">
                <span className="font-semibold text-slate-900">{n.title}</span>
                <span className="text-xs text-slate-400">{new Date(n.createdAt).toLocaleString()}</span>
              </div>
              <p className="mt-1 text-sm text-slate-600">{n.message}</p>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/* ===================== Date range + filter ===================== */
async function downloadExcel(filename: string, rows: Record<string, any>[]) {
  const XLSX = await import('xlsx');
  const ws = XLSX.utils.json_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  XLSX.writeFile(wb, filename);
}

function computeRange(
  period: 'current' | 'previous' | 'custom',
  customFrom: string,
  customTo: string
): { from?: string; to?: string } {
  const now = new Date();
  if (period === 'current') {
    return {
      from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
      to: now.toISOString(),
    };
  }
  if (period === 'previous') {
    return {
      from: new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString(),
      to: new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999).toISOString(),
    };
  }
  const out: { from?: string; to?: string } = {};
  if (customFrom) out.from = new Date(customFrom + 'T00:00:00').toISOString();
  if (customTo) out.to = new Date(customTo + 'T23:59:59').toISOString();
  return out;
}

function PeriodFilter({
  t,
  period,
  setPeriod,
  customFrom,
  setCustomFrom,
  customTo,
  setCustomTo,
}: {
  t: TranslateFn;
  period: 'current' | 'previous' | 'custom';
  setPeriod: (p: 'current' | 'previous' | 'custom') => void;
  customFrom: string;
  setCustomFrom: (v: string) => void;
  customTo: string;
  setCustomTo: (v: string) => void;
}) {
  const options = [
    { key: 'current' as const, label: t('partner.reports.thisMonth') },
    { key: 'previous' as const, label: t('partner.reports.previousMonth') },
    { key: 'custom' as const, label: t('partner.reports.customRange') },
  ];

  const dateInput =
    'border border-slate-300 rounded-lg px-3 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-400';

  return (
    <div className="flex items-center gap-3 flex-wrap">
      <div className="inline-flex rounded-xl bg-slate-100 p-1">
        {options.map((o) => (
          <button
            key={o.key}
            onClick={() => setPeriod(o.key)}
            className={`px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              period === o.key
                ? 'bg-amber-400 text-slate-950 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>

      {period === 'custom' && (
        <div className="flex items-center gap-2">
          <input
            type="date"
            value={customFrom}
            onChange={(e) => setCustomFrom(e.target.value)}
            className={dateInput}
          />
          <span className="text-sm text-slate-500">{t('partner.reports.to')}</span>
          <input
            type="date"
            value={customTo}
            onChange={(e) => setCustomTo(e.target.value)}
            className={dateInput}
          />
        </div>
      )}
    </div>
  );
}

/* ===================== Payouts ===================== */
async function downloadPayoutPDF(payout: any, partner: any, company: any, t: TranslateFn) {
  const { jsPDF } = await import('jspdf');
  const autoTable = (await import('jspdf-autotable')).default;

  const doc = new jsPDF();

  // شعار الشركة
  let logoData: string | null = null;
  try {
    const res = await fetch('/logo944Taxi.png');
    const blob = await res.blob();
    logoData = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  } catch {
    logoData = null;
  }

  const companyName = company?.brandName || '944 Taxi';
  const companyStreet = company?.addressStreet || '';
  const companyCity = [company?.addressPostalCode, company?.addressCity].filter(Boolean).join(' ');
  const companyCvr = company?.companyCvr || '';
  const companyPhone = company?.contactPhone || '';
  const companyEmail = company?.contactEmail || '';

  const partnerName = partner?.comName || '';
  const partnerAddress = partner?.comAddress || '';
  const partnerCvr = partner?.cvr || '';

  const kreditnota = `KN-${payout.period}`;
  const today = new Date().toLocaleDateString();
  const payDate = payout.dueDate || new Date(payout.paidAt).toLocaleDateString();
  const netAmount = Number(payout.netAmount).toFixed(2);

  // ===== Header =====
  // Left: company info
  doc.setFontSize(11);
  doc.setTextColor(20, 20, 20);
  doc.text(companyName, 14, 20);
  doc.setFontSize(8.5);
  doc.setTextColor(90, 90, 90);
  let y = 26;
  if (companyStreet) { doc.text(companyStreet, 14, y); y += 4.2; }
  if (companyCity) { doc.text(companyCity, 14, y); y += 4.2; }
  if (companyCvr) { doc.text(`CVR: ${companyCvr}`, 14, y); y += 4.2; }

  // Right: logo
  if (logoData) {
    try { doc.addImage(logoData, 'PNG', 150, 14, 46, 18); } catch { /* ignore */ }
  }

  // Right: Kreditnota block
  doc.setFontSize(12);
  doc.setTextColor(20, 20, 20);
  doc.text(t('partner.payouts.pdfTitle'), 150, 46);
  doc.setFontSize(8.5);
  doc.setTextColor(90, 90, 90);
  doc.text(`${t('partner.payouts.pdfKreditnota')}: ${kreditnota}`, 150, 52);
  doc.text(`${t('partner.payouts.pdfToday')}: ${today}`, 150, 56.5);
  doc.text(`${t('partner.payouts.pdfDate')}: ${payDate}`, 150, 61);

  // Total due (top right)
  doc.setFontSize(14);
  doc.setTextColor(20, 20, 20);
  doc.text(`${netAmount} DKK`, 150, 71);

  // Divider
  doc.setDrawColor(210);
  doc.line(14, 78, 196, 78);

  // ===== Partner info =====
  doc.setFontSize(11);
  doc.setTextColor(20, 20, 20);
  doc.text(t('partner.payouts.pdfPartner'), 14, 88);
  doc.setFontSize(9);
  doc.setTextColor(60, 60, 60);
  doc.text(partnerName, 14, 94);
  let py = 98.5;
  if (partnerAddress) { doc.text(partnerAddress, 14, py); py += 4.5; }
  if (partnerCvr) { doc.text(`CVR: ${partnerCvr}`, 14, py); py += 4.5; }

  // ===== Table =====
  autoTable(doc, {
    startY: py + 6,
    head: [[t('partner.payouts.pdfDesc'), t('partner.payouts.pdfAmount')]],
    body: [
      [t('partner.payouts.grossEarnings'), `${Number(payout.grossEarnings).toFixed(2)} DKK`],
      [t('partner.payouts.cashCollected'), `-${Number(payout.cashEarnings || 0).toFixed(2)} DKK`],
      [`${t('partner.payouts.commission')} (${Number(payout.commissionRate).toFixed(0)}%)`, `-${Number(payout.commissionAmount).toFixed(2)} DKK`],
      [t('partner.payouts.pdfNet'), `${netAmount} DKK`],
    ],
    headStyles: { fillColor: [30, 30, 30], textColor: 255 },
    theme: 'striped',
  });

  // ===== Footer =====
  const pageH = doc.internal.pageSize.getHeight();
  const footerY = pageH - 16;
  doc.setDrawColor(210);
  doc.line(14, footerY - 4, 196, footerY - 4);
  doc.setFontSize(8);
  doc.setTextColor(120, 120, 120);
  const footerLine1 = `${companyName}${companyStreet ? ' · ' + companyStreet : ''}${companyCity ? ' · ' + companyCity : ''}`;
  const footerLine2 = [companyCvr ? `CVR: ${companyCvr}` : '', companyPhone, companyEmail].filter(Boolean).join(' · ');
  doc.text(footerLine1, 14, footerY);
  doc.text(footerLine2, 14, footerY + 4.2);

  doc.save(`kreditnota-${payout.period}.pdf`);
}

function PayoutsTab({ t, partner, company }: { t: TranslateFn; partner: any; company: any }) {
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    fetch('/api/partner/payouts', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => setData(d))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading) return <Spinner />;

  const next = data?.nextPayout;
  const history = data?.history || [];

  return (
    <div className="grid gap-6">
      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4">{t('partner.payouts.nextPayout')}</h2>
        {next ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.period')}</div>
              <div className="text-lg font-bold text-slate-900">{next.period}</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.grossEarnings')}</div>
              <div className="text-lg font-bold text-slate-900">{Number(next.grossEarnings).toFixed(2)} DKK</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.cashCollected')}</div>
              <div className="text-lg font-bold text-slate-900">-{Number(next.cashEarnings || 0).toFixed(2)} DKK</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.commission')}</div>
              <div className="text-lg font-bold text-slate-900">-{Number(next.commissionAmount).toFixed(2)} DKK</div>
            </div>
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-4">
              <div className="text-xs text-amber-700">{t('partner.payouts.willReceive')}</div>
              <div className="text-lg font-bold text-amber-700">{Number(next.netAmount).toFixed(2)} DKK</div>
              <div className="text-xs text-slate-500 mt-1">{t('partner.payouts.due')} {next.dueDate}</div>
              {Number(next.settlementFee || 0) > 0 && (
                <div className="text-xs text-orange-600 mt-1">{t('partner.payouts.settlementFee')}: -{Number(next.settlementFee).toFixed(2)} DKK</div>
              )}
            </div>
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.period')}</div>
              <div className="text-lg font-bold text-slate-900">—</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.grossEarnings')}</div>
              <div className="text-lg font-bold text-slate-900">0.00 DKK</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.cashCollected')}</div>
              <div className="text-lg font-bold text-slate-900">-0.00 DKK</div>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <div className="text-xs text-slate-500">{t('partner.payouts.commission')}</div>
              <div className="text-lg font-bold text-slate-900">-0.00 DKK</div>
            </div>
            <div className="rounded-xl bg-amber-50 border border-amber-200 p-4">
              <div className="text-xs text-amber-700">{t('partner.payouts.willReceive')}</div>
              <div className="text-lg font-bold text-amber-700">0.00 DKK</div>
              <div className="text-xs text-slate-500 mt-1">{t('partner.payouts.settled')}</div>
            </div>
          </div>
        )}
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900 mb-4">{t('partner.payouts.previousPayouts')}</h2>
        {history.length === 0 ? (
          <EmptyCard text={t('partner.payouts.noPrevious')} />
        ) : (
          <div className="grid gap-3">
            {history.map((p: any) => (
              <div key={p.id} className="flex items-center justify-between gap-4 border border-slate-200 rounded-xl p-4 flex-wrap">
                <div>
                  <div className="font-semibold text-slate-900">{p.period}</div>
                  <div className="text-sm text-slate-500">{t('partner.payouts.paid')} {new Date(p.paidAt).toLocaleDateString()}</div>
                </div>
                <div className="text-right">
                  <div className="font-bold text-slate-900">{Number(p.netAmount).toFixed(2)} DKK</div>
                  <div className="text-xs text-slate-500">{t('partner.payouts.gross')} {Number(p.grossEarnings).toFixed(2)} - {t('partner.payouts.cash')} {Number(p.cashEarnings || 0).toFixed(2)} - {t('partner.payouts.comm')} {Number(p.commissionAmount).toFixed(2)}</div>
                </div>
                <button
                  onClick={() => downloadPayoutPDF(p, partner, company, t)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-sm font-medium text-slate-700 border border-slate-300 rounded-lg hover:bg-slate-50"
                >
                  <Download size={14} />{t('partner.payouts.pdf')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ===================== Shared ===================== */
function Spinner() {
  return (
    <div className="flex items-center justify-center py-12">
      <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-amber-400" />
    </div>
  );
}

function EmptyCard({ text }: { text: string }) {
  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-slate-500">
      {text}
    </div>
  );
}
