"use client";

import { useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import {
  Calendar,
  CheckCircle,
  Clock,
  CreditCard,
  Download,
  Edit,
  Filter,
  Loader2,
  MoreHorizontal,
  Phone,
  RefreshCw,
  Save,
  Search,
  Send,
  User,
  UserX,
  X,
  XCircle,
} from 'lucide-react';
import { useAdminTranslations } from '@/components/admin-i18n';

type TabKey = 'pending' | 'paid' | 'processing' | 'confirmedActive' | 'completed' | 'canceled' | 'refunding' | 'refunded';

const fetcher = (url: string) => fetch(url, { cache: 'no-store' }).then((r) => r.json());

const statusStyles: Record<string, string> = {
  COMPLETED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  DELIVERED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  PICKED_UP: 'bg-blue-50 text-blue-700 border-blue-200',
  CANCELED: 'bg-red-50 text-red-700 border-red-200',
  PROGRESSING: 'bg-blue-50 text-blue-700 border-blue-200',
  CONFIRMED: 'bg-cyan-50 text-cyan-700 border-cyan-200',
  REFUNDING: 'bg-amber-50 text-amber-700 border-amber-200',
  REFUNDED: 'bg-violet-50 text-violet-700 border-violet-200',
  PENDING: 'bg-gray-50 text-gray-700 border-gray-200',
  DISPATCHED: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  ONGOING: 'bg-sky-50 text-sky-700 border-sky-200',
};

// =============================================================================
// كتلة فروقات الأسعار: عرض التصحيحات وتسجيل التسوية اليدوية (توثيق فقط —
// لا ينفذ النظام أي دفع أو استرداد فعلي عند التسجيل).
// =============================================================================
function PriceAdjustmentBlock({ rideId, adjustments, onUpdated }: {
  rideId: number;
  adjustments: any[];
  onUpdated: () => void;
}) {
  const [methods, setMethods] = useState<Record<number, string>>({});
  const [refs, setRefs] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState<number | null>(null);

  if (!adjustments || adjustments.length === 0) return null;

  async function settle(id: number) {
    const method = (methods[id] || '').trim();
    if (!method) { alert('Please choose a settlement method'); return; }
    if (!confirm(`Record adjustment #${id} as settled (${method})? This only documents a settlement made outside the system — no payment is executed.`)) return;

    setSaving(id);
    try {
      const res = await fetch('/api/admin/bookings/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: rideId,
          action: 'SETTLE_PRICE_ADJUSTMENT',
          adjustmentId: id,
          method,
          reference: (refs[id] || '').trim() || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { alert(body.error || 'Failed to record settlement'); return; }
      onUpdated();
    } finally {
      setSaving(null);
    }
  }

  return (
    <section className="rounded-lg border border-purple-200 bg-purple-50 p-4">
      <h3 className="text-sm font-semibold text-purple-900">Price adjustments</h3>
      <div className="mt-2 space-y-2">
        {adjustments.map((a) => (
          <div key={a.id} className="rounded border border-purple-200 bg-white p-3 text-sm text-purple-900">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span className="font-semibold">
                {a.kind === 'CREDIT' ? 'Refund due to customer' : 'Additional due to company'}: {Math.abs(a.differenceOre / 100).toFixed(2)} DKK
              </span>
              <span>From {(a.previousAmountOre / 100).toFixed(2)} → {(a.newAmountOre / 100).toFixed(2)} DKK</span>
              <span className="font-semibold">{a.status}</span>
            </div>
            {a.reason && <div className="mt-1 text-xs text-purple-700">Reason: {a.reason}</div>}
            {a.status === 'SETTLED' ? (
              <div className="mt-1 text-xs text-emerald-700">
                Settled by admin #{a.settledById} via {a.settlementMethod} {a.settlementRef ? `(ref: ${a.settlementRef})` : ''} at {a.settledAt ? new Date(a.settledAt).toLocaleString() : '-'}
              </div>
            ) : (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select
                  value={methods[a.id] || ''}
                  onChange={(e) => setMethods((p) => ({ ...p, [a.id]: e.target.value }))}
                  className="rounded border border-gray-300 px-2 py-1 text-xs"
                >
                  <option value="">Settlement method…</option>
                  <option value="meter">Meter (cash)</option>
                  <option value="bank_transfer">Bank transfer</option>
                  <option value="waived">Waived</option>
                  <option value="other">Other</option>
                </select>
                <input
                  type="text"
                  placeholder="Reference (optional)"
                  value={refs[a.id] || ''}
                  onChange={(e) => setRefs((p) => ({ ...p, [a.id]: e.target.value }))}
                  className="rounded border border-gray-300 px-2 py-1 text-xs"
                />
                <button
                  onClick={() => settle(a.id)}
                  disabled={saving === a.id}
                  className="rounded bg-purple-600 px-2 py-1 text-xs font-medium text-white hover:bg-purple-700 disabled:opacity-50"
                >
                  {saving === a.id ? 'Saving…' : 'Mark as settled'}
                </button>
              </div>
            )}
          </div>
        ))}
        <p className="text-xs text-purple-700">
          Marking as settled only documents that the difference was handled outside the system — it never executes a payment or refund.
        </p>
      </div>
    </section>
  );
}

export default function AdminBookings() {
  const { t, language } = useAdminTranslations();
  const { data, mutate, isLoading } = useSWR('/api/admin/bookings', fetcher, { refreshInterval: 20000 });
  const rides = (data?.rides || []) as any[];

  const [searchTerm, setSearchTerm] = useState('');
  const [dateFilter, setDateFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [selectedBookings, setSelectedBookings] = useState<number[]>([]);
  const [currentTab, setCurrentTab] = useState<TabKey>('pending');
  const [selectedRide, setSelectedRide] = useState<any | null>(null);
  const [dispatchTarget, setDispatchTarget] = useState<any | null>(null);
  const [dispatchDriverId, setDispatchDriverId] = useState('');
  const [dispatchMode, setDispatchMode] = useState<'manual' | 'auto' | null>(null);
  const [dispatchError, setDispatchError] = useState('');

  const groups = useMemo(() => ({
    pending: rides.filter((r) => r.status === 'PENDING' && r.paymentStatus !== 'PAID'),
    paid: rides.filter((r) => r.paymentStatus === 'PAID'),
    processing: rides.filter((r) => r.status === 'PROGRESSING'),
    confirmedActive: rides.filter((r) => ['CONFIRMED', 'DISPATCHED', 'ONGOING', 'PICKED_UP'].includes(r.status)),
    completed: rides.filter((r) => r.status === 'COMPLETED'),
    canceled: rides.filter((r) => r.status === 'CANCELED'),
    refunding: rides.filter((r) => r.status === 'REFUNDING'),
    refunded: rides.filter((r) => r.status === 'REFUNDED'),
  }), [rides]);

  const tabs: Array<{ key: TabKey; label: string }> = [
    { key: 'pending', label: t('admin.bookings.pending') },
    { key: 'paid', label: t('admin.bookings.paid') },
    { key: 'processing', label: t('admin.bookings.processing') },
    { key: 'confirmedActive', label: t('admin.bookings.active') },
    { key: 'completed', label: t('admin.bookings.completed') },
    { key: 'canceled', label: t('admin.bookings.canceled') },
    { key: 'refunding', label: t('admin.bookings.refunding') },
    { key: 'refunded', label: t('admin.bookings.refunded') },
  ];

  useEffect(() => {
    const hash = window.location.hash?.slice(1) as TabKey;
    if (hash && groups[hash]) setCurrentTab(hash);
  }, [groups]);

  const isSearching = Boolean(searchTerm.trim());

  const filteredList = useMemo(() => {
    // When a search term is present, search across ALL bookings (not just the
    // current tab) so a ride number can be found immediately from any tab.
    const base = isSearching ? rides : groups[currentTab];
    return base.filter((ride: any) => {
      const term = searchTerm.trim().toLowerCase();
      const fullName = `${ride.user?.firstName || ''} ${ride.user?.lastName || ''}`.toLowerCase();

      // Numeric terms are treated as an exact ride-number lookup; text terms
      // match name/email/phone/addresses partially.
      const isNumeric = /^\d+$/.test(term);
      const matchesSearch = !term ||
        (isNumeric
          ? String(ride.id) === term
          : (fullName.includes(term) ||
             String(ride.user?.email || '').toLowerCase().includes(term) ||
             String(ride.user?.phone || '').toLowerCase().includes(term) ||
             String(ride.pickupAddress || '').toLowerCase().includes(term) ||
             String(ride.dropoffAddress || '').toLowerCase().includes(term)));

      const created = new Date(ride.createdAt);
      const today = new Date();
      const matchesDate = dateFilter === 'all' ||
        (dateFilter === 'today' && created.toDateString() === today.toDateString()) ||
        (dateFilter === 'week' && created >= new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000)) ||
        (dateFilter === 'month' && created.getMonth() === today.getMonth() && created.getFullYear() === today.getFullYear());

      const matchesStatus = statusFilter === 'all' || ride.status === statusFilter;
      return matchesSearch && matchesDate && matchesStatus;
    });
  }, [currentTab, dateFilter, groups, rides, searchTerm, statusFilter, isSearching]);

  const stats = useMemo(() => {
    const today = new Date().toDateString();
    const needsAction = rides.filter((r) => r.status === 'PENDING' || (r.paymentStatus !== 'PAID' && r.status !== 'CANCELED')).length;
    return {
      total: rides.length,
      today: rides.filter((r) => new Date(r.createdAt).toDateString() === today).length,
      needsAction,
      active: groups.confirmedActive.length,
      revenue: rides.filter((r) => r.paymentStatus === 'PAID').reduce((sum, r) => sum + Number(r.price || 0), 0),
    };
  }, [groups.confirmedActive.length, rides]);

  function switchTab(key: TabKey) {
    setCurrentTab(key);
    window.location.hash = key;
    setSelectedBookings([]);
  }

  function openDispatchModal(ride: any) {
    setDispatchTarget(ride);
    setDispatchDriverId(ride?.driverId ? String(ride.driverId) : '');
    setDispatchError('');
    setDispatchMode(null);
  }

  function closeDispatchModal() {
    setDispatchTarget(null);
    setDispatchDriverId('');
    setDispatchError('');
  }

  async function submitDispatch(mode: 'manual' | 'auto') {
    if (!dispatchTarget) return;

    if (mode === 'manual') {
      const parsedDriverId = Number(dispatchDriverId);
      if (!Number.isInteger(parsedDriverId) || parsedDriverId <= 0) {
        setDispatchError(t('admin.bookings.dispatchDriverInvalid', 'Enter a valid driver ID.'));
        return;
      }
    }

    setDispatchMode(mode);
    setDispatchError('');

    try {
      const res = await fetch('/api/admin/bookings/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          mode === 'manual'
            ? { id: dispatchTarget.id, mode, driverId: Number(dispatchDriverId) }
            : { id: dispatchTarget.id, mode }
        ),
      });

      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setDispatchError(body.error || t('admin.bookings.dispatchFailed', 'Dispatch failed.'));
        return;
      }

      await mutate();

      if (selectedRide?.id === dispatchTarget.id && body?.ride) {
        setSelectedRide((prev: any) => prev?.id === body.ride.id ? { ...prev, ...body.ride } : prev);
      }

      closeDispatchModal();
      if (body?.message) {
        alert(body.message);
      }
    } catch (error) {
      setDispatchError(t('admin.bookings.dispatchFailed', 'Dispatch failed.'));
    } finally {
      setDispatchMode(null);
    }
  }

  async function applyAction(id: number, action: string) {
    if (!confirm(`${t('admin.bookings.confirmAction')} #${id}?`)) return;
    const res = await fetch('/api/admin/bookings/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, action }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(body.error || 'Action failed');
      return;
    }
    await mutate();

    if (action === 'UNASSIGN') {
      // Reflect the unassigned state in the open details modal
      if (body?.ride) {
        setSelectedRide((prev: any) => (prev && prev.id === id
          ? { ...prev, driverId: null, car: null, driver: null, status: body.ride.status, explanation: body.ride.explanation }
          : prev));
      }
      const assignNew = confirm(
        `${t('admin.bookings.removeDriver')} ✅\n${body?.message || ''}\n\n${t('admin.bookings.assignNewDriverPrompt')}`
      );
      if (assignNew) {
        const updatedRide = selectedRide && selectedRide.id === id
          ? { ...selectedRide, driverId: null, car: null, driver: null, status: 'CONFIRMED' }
          : (body?.ride || { id });
        openDispatchModal(updatedRide);
      } else {
        setSelectedRide(null);
      }
      return;
    }

    if (body?.message) {
      alert(body.message);
    }
    setSelectedRide(null);
  }

  async function handleBulkAction(action: string) {
    if (selectedBookings.length === 0) return;
    if (!confirm(t('admin.bookings.bulkConfirm'))) return;

    for (const id of selectedBookings) {
      await fetch('/api/admin/bookings/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, action }),
      });
    }
    setSelectedBookings([]);
    mutate();
  }

  function exportToCSV() {
    const headers = ['ID', 'User', 'Pickup', 'Stop', 'Dropoff', 'Time', 'Price', 'Status', 'Payment', 'Method'];
    const rows = filteredList.map((ride) => [
      ride.id,
      `${ride.user?.firstName || ''} ${ride.user?.lastName || ''}`,
      ride.pickupAddress,
      ride.stopAddress || '',
      ride.dropoffAddress,
      new Date(ride.pickupTime).toLocaleString(),
      ride.price,
      ride.status,
      ride.paymentStatus,
      ride.paymentMethod || 'N/A',
    ]);
    const csv = [headers, ...rows].map((row) => row.map((cell) => `"${String(cell || '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bookings-${currentTab}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    window.URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-5 px-4 py-6">
      <header className="rounded-lg border border-gray-200 bg-white px-5 py-4 shadow-sm">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
          <div>
            <h1 className="text-xl font-semibold text-gray-950">{t('admin.bookings.title')}</h1>
            <p className="mt-1 text-sm text-gray-500">{t('admin.bookings.subtitle')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => mutate()} className="inline-flex h-9 items-center gap-2 rounded-md border border-gray-200 bg-white px-3 text-sm font-medium text-gray-700 hover:bg-gray-50">
              <RefreshCw size={15} />
              {t('admin.common.refresh')}
            </button>
            <button onClick={exportToCSV} className="inline-flex h-9 items-center gap-2 rounded-md bg-gray-900 px-3 text-sm font-medium text-white hover:bg-gray-800">
              <Download size={15} />
              {t('admin.common.exportCsv')}
            </button>
          </div>
        </div>
      </header>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
        <Metric label={t('admin.bookings.total')} value={stats.total} icon={<Clock size={18} />} />
        <Metric label={t('admin.bookings.today')} value={stats.today} icon={<Calendar size={18} />} />
        <Metric label={t('admin.bookings.needsAction')} value={stats.needsAction} icon={<MoreHorizontal size={18} />} tone="amber" />
        <Metric label={t('admin.bookings.active')} value={stats.active} icon={<CheckCircle size={18} />} tone="green" />
        <Metric label={t('admin.bookings.revenue')} value={`${stats.revenue.toFixed(0)} DKK`} icon={<CreditCard size={18} />} />
      </div>

      <div className="rounded-lg border border-gray-200 bg-white shadow-sm">
        <div className="border-b border-gray-100 px-4 pt-4">
          <div className="flex gap-2 overflow-x-auto pb-3">
            {tabs.map((tab) => (
              <button
                key={tab.key}
                onClick={() => switchTab(tab.key)}
                className={`inline-flex h-9 shrink-0 items-center gap-2 rounded-md border px-3 text-sm font-medium ${
                  currentTab === tab.key
                    ? 'border-gray-900 bg-gray-900 text-white'
                    : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
                }`}
              >
                {tab.label}
                <span className={`rounded px-1.5 py-0.5 text-xs ${currentTab === tab.key ? 'bg-white/15' : 'bg-gray-100 text-gray-600'}`}>
                  {groups[tab.key].length}
                </span>
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-col gap-3 border-b border-gray-100 bg-gray-50/60 p-4 xl:flex-row xl:items-center xl:justify-between">
          <div className="relative w-full xl:max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
            <input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={`${t('admin.common.search')} (${t('admin.bookings.bookingId')} / ${t('admin.bookings.customer')})...`}
              className="h-10 w-full rounded-md border border-gray-200 bg-white pl-9 pr-9 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            />
            {searchTerm && (
              <button
                onClick={() => setSearchTerm('')}
                aria-label={t('admin.common.clear')}
                className="absolute right-2 top-1/2 -translate-y-1/2 flex h-6 w-6 items-center justify-center rounded text-gray-400 hover:bg-gray-100 hover:text-gray-600"
              >
                <X size={14} />
              </button>
            )}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <FilterSelect value={dateFilter} onChange={setDateFilter} icon={<Calendar size={15} />}>
              <option value="all">{t('admin.bookings.allDates')}</option>
              <option value="today">{t('admin.bookings.today')}</option>
              <option value="week">{t('admin.bookings.thisWeek')}</option>
              <option value="month">{t('admin.bookings.thisMonth')}</option>
            </FilterSelect>
            <FilterSelect value={statusFilter} onChange={setStatusFilter} icon={<Filter size={15} />}>
              <option value="all">{t('admin.bookings.allStatuses')}</option>
              {['PENDING', 'PROGRESSING', 'CONFIRMED', 'DISPATCHED', 'ONGOING', 'COMPLETED', 'CANCELED', 'REFUNDING', 'REFUNDED'].map((status) => (
                <option key={status} value={status}>{formatStatus(status)}</option>
              ))}
            </FilterSelect>
          </div>
        </div>

        {isSearching && (
          <div className="flex items-center justify-between border-b border-blue-100 bg-blue-50 px-4 py-2">
            <span className="text-xs font-medium text-blue-800">
              {t('admin.bookings.searchAllHint', 'Searching all bookings')}
              {' · '}{filteredList.length} {t('admin.bookings.results', 'results')}
            </span>
            <button onClick={() => { setSearchTerm(''); setDateFilter('all'); setStatusFilter('all'); }} className="text-xs font-medium text-blue-700 hover:text-blue-900">
              {t('admin.common.clearFilters')}
            </button>
          </div>
        )}

        {selectedBookings.length > 0 && (
          <div className="flex flex-col gap-3 border-b border-blue-100 bg-blue-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
            <span className="text-sm font-medium text-blue-800">{selectedBookings.length} {t('admin.bookings.selected')}</span>
            <div className="flex flex-wrap gap-2">
              <ActionButton label={t('admin.common.confirm')} icon={<CheckCircle size={14} />} onClick={() => handleBulkAction('CONFIRM')} />
              <ActionButton label={t('admin.common.cancel')} icon={<XCircle size={14} />} onClick={() => handleBulkAction('CANCEL')} danger />
              <ActionButton label={t('admin.bookings.markPaid')} icon={<CreditCard size={14} />} onClick={() => handleBulkAction('MARK_PAID')} />
              <button onClick={() => setSelectedBookings([])} className="h-8 rounded-md border border-gray-200 bg-white px-3 text-sm text-gray-600 hover:bg-gray-50">{t('admin.common.clear')}</button>
            </div>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-left text-sm">
            <thead className="border-b border-gray-100 bg-white text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    checked={selectedBookings.length === filteredList.length && filteredList.length > 0}
                    onChange={(e) => setSelectedBookings(e.target.checked ? filteredList.map((r) => r.id) : [])}
                    className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                  />
                </th>
                <th className="px-4 py-3">{t('admin.bookings.bookingId')}</th>
                <th className="px-4 py-3">{t('admin.bookings.pickup')}</th>
                <th className="px-4 py-3">{t('admin.bookings.customer')}</th>
                <th className="px-4 py-3">{t('admin.bookings.route')}</th>
                <th className="px-4 py-3">{t('admin.bookings.price')}</th>
                <th className="px-4 py-3">{t('admin.bookings.status')}</th>
                <th className="px-4 py-3">{t('admin.bookings.payment')}</th>
                <th className="px-4 py-3 text-right">{t('admin.common.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {isLoading && (
                <tr><td colSpan={9} className="px-4 py-12 text-center text-gray-500">Loading...</td></tr>
              )}
              {!isLoading && filteredList.map((ride: any) => (
                <tr key={ride.id} className="hover:bg-gray-50/70">
                  <td className="px-4 py-3">
                    <input
                      type="checkbox"
                      checked={selectedBookings.includes(ride.id)}
                      onChange={(e) => {
                        setSelectedBookings((prev) => e.target.checked ? [...prev, ride.id] : prev.filter((id) => id !== ride.id));
                      }}
                      className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
                    />
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-semibold text-gray-950">#{ride.id}</div>
                    <div className="text-xs text-gray-500">{formatDate(ride.createdAt, language)}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-gray-900">{formatDate(ride.pickupTime, language)}</div>
                    <div className="text-xs text-gray-500">{formatTime(ride.pickupTime, language)}</div>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <span className="flex h-8 w-8 items-center justify-center rounded-md bg-gray-100 text-gray-500">
                        <User size={15} />
                      </span>
                      <div>
                        <div className="font-medium text-gray-900">{displayName(ride)}</div>
                        <div className="text-xs text-gray-500">{ride.user?.email || '-'}</div>
                      </div>
                    </div>
                  </td>
                  <td className="max-w-sm px-4 py-3">
                    <RoutePreview ride={ride} />
                  </td>
                  <td className="px-4 py-3 font-semibold text-gray-950">{Number(ride.price || 0).toFixed(2)} DKK</td>
                  <td className="px-4 py-3"><StatusBadge status={ride.status} /></td>
                  <td className="px-4 py-3"><PaymentBadge ride={ride} /></td>
                  <td className="px-4 py-3 text-right">
                    <div className="flex justify-end gap-2">
                      <button onClick={() => setSelectedRide(ride)} className="inline-flex h-8 items-center gap-1.5 rounded-md border border-gray-200 bg-white px-2.5 text-xs font-medium text-gray-700 hover:bg-gray-50">
                        <MoreHorizontal size={14} />
                        {t('admin.common.details')}
                      </button>
                      <QuickAction ride={ride} t={t} onAction={applyAction} onDispatch={openDispatchModal} />
                    </div>
                  </td>
                </tr>
              ))}
              {!isLoading && filteredList.length === 0 && (
                <tr>
                  <td colSpan={9} className="px-4 py-14 text-center">
                    <div className="mx-auto flex max-w-sm flex-col items-center">
                      <Search size={30} className="text-gray-300" />
                      <div className="mt-3 font-medium text-gray-900">{t('admin.common.noResults')}</div>
                      <button onClick={() => { setSearchTerm(''); setDateFilter('all'); setStatusFilter('all'); }} className="mt-3 text-sm font-medium text-blue-600 hover:text-blue-700">
                        {t('admin.common.clearFilters')}
                      </button>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedRide && (
        <BookingModal
          ride={selectedRide}
          t={t}
          language={language}
          onClose={() => setSelectedRide(null)}
          onAction={applyAction}
          onDispatch={openDispatchModal}
          onEdited={async (updatedRide: any) => {
            await mutate();
            setSelectedRide((prev: any) => (prev && prev.id === updatedRide.id ? { ...prev, ...updatedRide } : prev));
          }}
          onUpdated={() => mutate()}
        />
      )}

      {dispatchTarget && (
        <DispatchRideModal
          ride={dispatchTarget}
          t={t}
          driverId={dispatchDriverId}
          busyMode={dispatchMode}
          error={dispatchError}
          onClose={closeDispatchModal}
          onChangeDriverId={setDispatchDriverId}
          onManualDispatch={() => submitDispatch('manual')}
          onAutoDispatch={() => submitDispatch('auto')}
        />
      )}
    </div>
  );
}

function Metric({ label, value, icon, tone = 'blue' }: { label: string; value: string | number; icon: React.ReactNode; tone?: 'blue' | 'green' | 'amber' }) {
  const colors = {
    blue: 'bg-blue-50 text-blue-700',
    green: 'bg-emerald-50 text-emerald-700',
    amber: 'bg-amber-50 text-amber-700',
  };
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="text-xs font-medium uppercase tracking-wide text-gray-500">{label}</div>
        <span className={`flex h-8 w-8 items-center justify-center rounded-md ${colors[tone]}`}>{icon}</span>
      </div>
      <div className="mt-2 text-2xl font-semibold text-gray-950">{value}</div>
    </div>
  );
}

function FilterSelect({ value, onChange, icon, children }: { value: string; onChange: (value: string) => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="relative">
      <span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400">{icon}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className="h-10 rounded-md border border-gray-200 bg-white pl-9 pr-8 text-sm text-gray-700 outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100">
        {children}
      </select>
    </div>
  );
}

function QuickAction({ ride, t, onAction, onDispatch }: { ride: any; t: (path: string) => string; onAction: (id: number, action: string) => void; onDispatch: (ride: any) => void }) {
  const hasDriver = Boolean(ride.driverId || ride.driver);
  const action = ride.status === 'PENDING'
    ? { key: 'CONFIRM', label: t('admin.common.confirm'), icon: <CheckCircle size={14} /> }
    : ride.status === 'CONFIRMED' && !hasDriver
      ? { key: 'DISPATCH', label: t('admin.bookings.assignDriver'), icon: <Send size={14} /> }
      : ['DISPATCHED', 'ONGOING', 'PICKED_UP'].includes(ride.status)
        ? { key: 'DELIVERED', label: t('admin.bookings.delivered'), icon: <CheckCircle size={14} /> }
        : null;

  const canUnassign = hasDriver && ['CONFIRMED', 'DISPATCHED', 'ONGOING'].includes(ride.status);

  if (!action && !canUnassign) return null;

  return (
    <div className="flex justify-end gap-2">
      {action && (
        <button
          onClick={() => action.key === 'DISPATCH' ? onDispatch(ride) : onAction(ride.id, action.key)}
          className="inline-flex h-8 items-center gap-1.5 rounded-md bg-blue-600 px-2.5 text-xs font-medium text-white hover:bg-blue-700"
        >
          {action.icon}
          {action.label}
        </button>
      )}
      {canUnassign && (
        <button
          onClick={() => onAction(ride.id, 'UNASSIGN')}
          className="inline-flex h-8 items-center gap-1.5 rounded-md border border-red-200 bg-red-50 px-2.5 text-xs font-medium text-red-700 hover:bg-red-100"
        >
          <UserX size={14} />
          {t('admin.bookings.removeDriver')}
        </button>
      )}
    </div>
  );
}

function BookingModal({ ride, t, language, onClose, onAction, onDispatch, onEdited, onUpdated }: { ride: any; t: (path: string, fallback?: string) => string; language: string; onClose: () => void; onAction: (id: number, action: string) => void; onDispatch: (ride: any) => void; onEdited: (ride: any) => void; onUpdated?: () => void }) {
  const actions = getBookingActions(ride, t);
  const [editMode, setEditMode] = useState(false);

  if (editMode) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
        <div className="max-h-[90vh] w-full max-w-3xl overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
          <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
            <div className="flex items-center gap-2">
              <Edit size={16} className="text-gray-500" />
              <h2 className="text-lg font-semibold text-gray-950">{t('admin.bookings.editBooking', 'Edit booking')} #{ride.id}</h2>
            </div>
            <button onClick={onClose} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-gray-200 text-gray-500 hover:bg-gray-50">
              <X size={16} />
            </button>
          </div>
          <EditBookingForm
            ride={ride}
            t={t}
            onCancel={() => setEditMode(false)}
            onSaved={(updated) => {
              setEditMode(false);
              onEdited(updated);
            }}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="max-h-[90vh] w-full max-w-4xl overflow-hidden rounded-2xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="sticky top-0 z-10 border-b border-gray-100 bg-white px-5 py-4">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="text-xs uppercase tracking-wide text-gray-500">{t('admin.bookings.bookingId')} #{ride.id}</div>
              <h2 className="truncate text-lg font-semibold text-gray-950">{displayName(ride)}</h2>
            </div>
            <button onClick={onClose} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-gray-200 text-gray-500 hover:bg-gray-50">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="max-h-[calc(90vh-73px)] overflow-y-auto px-5 py-5">
          <div className="grid gap-5 xl:grid-cols-[minmax(0,1.2fr)_minmax(280px,0.8fr)]">
            <div className="space-y-5">
              <div className="grid grid-cols-2 gap-3">
                <InfoBox label={t('admin.bookings.status')} value={formatStatus(ride.status)} />
                <InfoBox label={t('admin.bookings.payment')} value={ride.paymentStatus || '-'} />
                <InfoBox label={t('admin.bookings.pickup')} value={`${formatDate(ride.pickupTime, language)} ${formatTime(ride.pickupTime, language)}`} />
                <InfoBox label={t('admin.bookings.price')} value={`${Number(ride.price || 0).toFixed(2)} DKK`} />
              </div>

              {ride.meterPriceDriver != null && (
                <section className="rounded-lg border border-amber-200 bg-amber-50 p-4">
                  <h3 className="text-sm font-semibold text-amber-900">{t('admin.bookings.meterPrice', 'Meter price')}</h3>
                  <div className="mt-2 grid grid-cols-2 gap-3 text-sm text-amber-900">
                    <div>
                      <div className="text-xs text-amber-700">{t('admin.bookings.meterPriceDriver', 'Driver reported')}</div>
                      <div className="font-semibold">{Number(ride.meterPriceDriver).toFixed(2)} DKK</div>
                    </div>
                    {ride.meterPriceRider != null && (
                      <div>
                        <div className="text-xs text-amber-700">{t('admin.bookings.meterPriceRider', 'Rider reported')}</div>
                        <div className="font-semibold">{Number(ride.meterPriceRider).toFixed(2)} DKK</div>
                      </div>
                    )}
                    <div>
                      <div className="text-xs text-amber-700">{t('admin.bookings.meterPriceStatus', 'Meter status')}</div>
                      <div className="font-semibold">{ride.meterPriceStatus || '-'}</div>
                    </div>
                    {ride.finalPrice != null && (
                      <div>
                        <div className="text-xs text-amber-700">{t('admin.bookings.finalPrice', 'Final price')}</div>
                        <div className="font-semibold">{Number(ride.finalPrice).toFixed(2)} DKK</div>
                      </div>
                    )}
                  </div>
                </section>
              )}

              {ride.PriceDisputes && ride.PriceDisputes.length > 0 && (
                <section className="rounded-lg border border-red-200 bg-red-50 p-4">
                  <h3 className="text-sm font-semibold text-red-900">{t('admin.bookings.priceDispute', 'Price dispute')}</h3>
                  {ride.PriceDisputes.map((d: any) => (
                    <div key={d.id} className="mt-2 grid grid-cols-2 gap-3 text-sm text-red-900">
                      <div>
                        <div className="text-xs text-red-700">Estimated (øre)</div>
                        <div className="font-semibold">{(d.estimatedPriceOre / 100).toFixed(2)} DKK</div>
                      </div>
                      <div>
                        <div className="text-xs text-red-700">Driver (øre)</div>
                        <div className="font-semibold">{(d.driverPriceOre / 100).toFixed(2)} DKK</div>
                      </div>
                      {d.customerPriceOre != null && (
                        <div>
                          <div className="text-xs text-red-700">Customer (øre)</div>
                          <div className="font-semibold">{(d.customerPriceOre / 100).toFixed(2)} DKK</div>
                        </div>
                      )}
                      <div>
                        <div className="text-xs text-red-700">Decision</div>
                        <div className="font-semibold">{d.decision}</div>
                      </div>
                      <div>
                        <div className="text-xs text-red-700">Difference</div>
                        <div className="font-semibold">{(d.differenceOre / 100).toFixed(2)} DKK</div>
                      </div>
                      {d.customerReply && (
                        <div>
                          <div className="text-xs text-red-700">Customer reply</div>
                          <div className="font-semibold">{d.customerReply}</div>
                        </div>
                      )}
                    </div>
                  ))}
                </section>
              )}

              <PriceAdjustmentBlock
                rideId={ride.id}
                adjustments={ride.PriceAdjustments || []}
                onUpdated={() => (onUpdated ? onUpdated() : undefined)}
              />

              <section className="rounded-lg border border-gray-200 p-4">
                <h3 className="text-sm font-semibold text-gray-900">{t('admin.bookings.route')}</h3>
                <div className="mt-3">
                  <RoutePreview ride={ride} expanded />
                </div>
              </section>

              <section className="rounded-lg border border-gray-200 p-4">
                <h3 className="text-sm font-semibold text-gray-900">{t('admin.bookings.passenger')}</h3>
                <div className="mt-3 space-y-1 text-sm text-gray-600">
                  <div>{displayName(ride)}</div>
                  <div>{ride.user?.email || '-'}</div>
                  <div>{ride.user?.phone || '-'}</div>
                </div>
              </section>

              <section className="rounded-lg border border-gray-200 p-4">
                <h3 className="text-sm font-semibold text-gray-900">{t('admin.bookings.driver')}</h3>
                {ride.driverId || ride.driver ? (
                  <div className="mt-3 space-y-1.5 text-sm text-gray-600">
                    <div className="flex items-center gap-2 font-medium text-gray-900">
                      <User size={15} className="text-gray-400" />
                      {driverName(ride)}
                    </div>
                    <div>{t('admin.bookings.driverId')}: #{ride.driver?.id ?? ride.driverId}</div>
                    {driverPhone(ride) && (
                      <div className="flex items-center gap-2">
                        <Phone size={14} className="text-gray-400" />
                        <a href={`tel:${driverPhone(ride)}`} className="text-blue-600 hover:underline">{driverPhone(ride)}</a>
                      </div>
                    )}
                    {driverCar(ride) && <div>{t('admin.bookings.car')}: {driverCar(ride)}</div>}
                    {ride.driver?.rating != null && <div>{t('admin.bookings.rating')}: {Number(ride.driver.rating).toFixed(2)}</div>}
                    <div className="flex items-center gap-2">
                      <span className={`h-2 w-2 rounded-full ${ride.driver?.isOnline ? 'bg-emerald-500' : 'bg-gray-300'}`} />
                      <span>{ride.driver?.isOnline ? t('admin.bookings.online') : t('admin.bookings.offline')}</span>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 text-sm text-gray-400">{t('admin.bookings.noDriver')}</div>
                )}
              </section>
            </div>

            <section className="rounded-lg border border-gray-200 p-4">
              <h3 className="text-sm font-semibold text-gray-900">{t('admin.common.actions')}</h3>
              <div className="mt-3 grid gap-2">
                <button
                  onClick={() => setEditMode(true)}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-gray-300 bg-white px-3 text-sm font-medium text-gray-800 hover:bg-gray-100"
                >
                  <Edit size={15} />
                  {t('admin.bookings.edit', 'Edit')}
                </button>
                {actions.map((action) => (
                  <button
                    key={action.key}
                    onClick={() => action.key === 'DISPATCH' ? onDispatch(ride) : onAction(ride.id, action.key)}
                    className={`inline-flex h-10 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium ${
                      action.key === 'DISPATCH'
                        ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100'
                        : action.key === 'CANCEL'
                          ? 'border-red-200 bg-red-50 text-red-700 hover:bg-red-100'
                          : 'border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    <action.Icon size={15} />
                    {action.label}
                  </button>
                ))}
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

function EditBookingForm({ ride, t, onCancel, onSaved }: { ride: any; t: (path: string, fallback?: string) => string; onCancel: () => void; onSaved: (updated: any) => void }) {
  const toLocalInput = (value: any) => {
    if (!value) return '';
    const d = new Date(value);
    if (isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  const [form, setForm] = useState({
    riderName: ride.riderName || '',
    passengers: ride.passengers ?? 1,
    pickupAddress: ride.pickupAddress || '',
    stopAddress: ride.stopAddress || '',
    dropoffAddress: ride.dropoffAddress || '',
    pickupTime: toLocalInput(ride.pickupTime),
    distanceKm: ride.distanceKm ?? '',
    durationMin: ride.durationMin ?? '',
    price: ride.price ?? 0,
    paymentMethod: ride.paymentMethod || '',
    driverNote: ride.driverNote || '',
    meterPriceDriver: ride.meterPriceDriver ?? '',
    meterPriceRider: ride.meterPriceRider ?? '',
    meterPriceStatus: ride.meterPriceStatus || '',
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const set = (key: string, value: any) => setForm((prev) => ({ ...prev, [key]: value }));

  const toNum = (v: any) => {
    if (v === '' || v === null || v === undefined) return null;
    const n = Number(v);
    return isNaN(n) ? null : n;
  };

  const handleSubmit = async () => {
    setSaving(true);
    setError('');

    try {
      const payload: any = {
        id: ride.id,
        riderName: form.riderName.trim() || ride.riderName || '',
        passengers: Number(form.passengers) || 1,
        pickupAddress: form.pickupAddress.trim(),
        dropoffAddress: form.dropoffAddress.trim(),
        stopAddress: form.stopAddress.trim() ? form.stopAddress.trim() : null,
        price: Number(form.price) || 0,
        paymentMethod: form.paymentMethod || null,
        driverNote: form.driverNote || null,
        distanceKm: toNum(form.distanceKm),
        durationMin: toNum(form.durationMin) === null ? null : Math.round(toNum(form.durationMin) as number),
        meterPriceDriver: toNum(form.meterPriceDriver),
        meterPriceRider: toNum(form.meterPriceRider),
        meterPriceStatus: form.meterPriceStatus || null,
      };
      if (form.pickupTime) payload.pickupTime = form.pickupTime;

      const res = await fetch('/api/admin/bookings/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error || t('admin.bookings.editFailed', 'Failed to save changes'));
        return;
      }
      onSaved(body.ride);
    } catch (e) {
      setError(t('admin.bookings.editFailed', 'Failed to save changes'));
    } finally {
      setSaving(false);
    }
  };

  const field = (label: string, children: React.ReactNode) => (
    <div>
      <label className="mb-1 block text-xs font-medium text-gray-600">{label}</label>
      {children}
    </div>
  );

  const inputCls = 'h-10 w-full rounded-md border border-gray-200 px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100';

  return (
    <div className="max-h-[calc(90vh-73px)] overflow-y-auto px-5 py-5">
      <div className="grid gap-4 sm:grid-cols-2">
        {field(t('admin.bookings.riderName', 'Passenger name'), (
          <input className={inputCls} value={form.riderName} onChange={(e) => set('riderName', e.target.value)} />
        ))}
        {field(t('admin.bookings.passengers', 'Passengers'), (
          <input type="number" min="1" className={inputCls} value={form.passengers} onChange={(e) => set('passengers', e.target.value)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4">
        {field(t('admin.bookings.pickupAddress', 'Pickup address'), (
          <input className={inputCls} value={form.pickupAddress} onChange={(e) => set('pickupAddress', e.target.value)} />
        ))}
        {field(t('admin.bookings.stopAddress', 'Stop address'), (
          <input className={inputCls} value={form.stopAddress} onChange={(e) => set('stopAddress', e.target.value)} placeholder={t('admin.bookings.optional', 'Optional')} />
        ))}
        {field(t('admin.bookings.dropoffAddress', 'Dropoff address'), (
          <input className={inputCls} value={form.dropoffAddress} onChange={(e) => set('dropoffAddress', e.target.value)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {field(t('admin.bookings.pickupTime', 'Pickup time'), (
          <input type="datetime-local" className={inputCls} value={form.pickupTime} onChange={(e) => set('pickupTime', e.target.value)} />
        ))}
        {field(t('admin.bookings.paymentMethod', 'Payment method'), (
          <input className={inputCls} value={form.paymentMethod} onChange={(e) => set('paymentMethod', e.target.value)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {field(t('admin.bookings.price', 'Price') + ' (DKK)', (
          <input type="number" step="0.01" min="0" className={inputCls} value={form.price} onChange={(e) => set('price', e.target.value)} />
        ))}
        {field(t('admin.bookings.distanceKm', 'Distance (km)'), (
          <input type="number" step="0.1" min="0" className={inputCls} value={form.distanceKm} onChange={(e) => set('distanceKm', e.target.value)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {field(t('admin.bookings.durationMin', 'Duration (min)'), (
          <input type="number" step="1" min="0" className={inputCls} value={form.durationMin} onChange={(e) => set('durationMin', e.target.value)} />
        ))}
        {field(t('admin.bookings.meterPriceDriver', 'Meter price (driver)'), (
          <input type="number" step="0.01" min="0" className={inputCls} value={form.meterPriceDriver} onChange={(e) => set('meterPriceDriver', e.target.value)} />
        ))}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {field(t('admin.bookings.meterPriceRider', 'Meter price (rider)'), (
          <input type="number" step="0.01" min="0" className={inputCls} value={form.meterPriceRider} onChange={(e) => set('meterPriceRider', e.target.value)} />
        ))}
        {field(t('admin.bookings.meterPriceStatus', 'Meter status'), (
          <select className={inputCls} value={form.meterPriceStatus} onChange={(e) => set('meterPriceStatus', e.target.value)}>
            <option value="">—</option>
            <option value="PENDING">PENDING</option>
            <option value="CONFIRMED">CONFIRMED</option>
            <option value="DISPUTED">DISPUTED</option>
            <option value="NO_RESPONSE">NO_RESPONSE</option>
          </select>
        ))}
      </div>

      <div className="mt-4">
        {field(t('admin.bookings.driverNote', 'Driver note'), (
          <textarea rows={3} className="w-full rounded-md border border-gray-200 px-3 py-2 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100" value={form.driverNote} onChange={(e) => set('driverNote', e.target.value)} />
        ))}
      </div>

      {error && (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>
      )}

      <div className="mt-5 flex justify-end gap-3 border-t border-gray-100 pt-4">
        <button onClick={onCancel} disabled={saving} className="inline-flex h-10 items-center justify-center gap-2 rounded-md border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60">
          {t('admin.common.cancel')}
        </button>
        <button onClick={handleSubmit} disabled={saving} className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60">
          {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
          {saving ? t('admin.common.saving') : t('admin.bookings.save', 'Save')}
        </button>
      </div>
    </div>
  );
}

function DispatchRideModal({
  ride,
  t,
  driverId,
  busyMode,
  error,
  onClose,
  onChangeDriverId,
  onManualDispatch,
  onAutoDispatch,
}: {
  ride: any;
  t: (path: string, fallback?: string) => string;
  driverId: string;
  busyMode: 'manual' | 'auto' | null;
  error: string;
  onClose: () => void;
  onChangeDriverId: (value: string) => void;
  onManualDispatch: () => void;
  onAutoDispatch: () => void;
}) {
  const isBusy = Boolean(busyMode);

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4" onClick={() => { if (!isBusy) onClose(); }}>
      <div className="w-full max-w-lg rounded-2xl bg-white shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold text-gray-950">
              {t('admin.bookings.dispatchModalTitle', 'Dispatch ride')} #{ride.id}
            </h2>
            <p className="mt-1 text-sm text-gray-500">
              {ride.scheduled
                ? t('admin.bookings.dispatchModalScheduled', 'Assign a driver for this scheduled ride or let the system handle it automatically.')
                : t('admin.bookings.dispatchModalImmediate', 'Send this ride to a specific driver or ask the system to find the nearest available car.')}
            </p>
          </div>
          <button onClick={onClose} disabled={isBusy} className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-gray-200 text-gray-500 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60">
            <X size={16} />
          </button>
        </div>

        <div className="space-y-4 px-5 py-5">
          <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
            <div className="text-sm font-semibold text-gray-900">{displayName(ride)}</div>
            <div className="mt-1 text-sm text-gray-600">{ride.pickupAddress}</div>
            <div className="text-sm text-gray-500">{ride.dropoffAddress}</div>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-medium text-gray-700">
              {t('admin.bookings.dispatchDriverId', 'Driver ID')}
            </label>
            <input
              type="number"
              min="1"
              value={driverId}
              onChange={(e) => onChangeDriverId(e.target.value)}
              placeholder={t('admin.bookings.dispatchDriverPlaceholder', 'Enter driver ID')}
              className="h-11 w-full rounded-md border border-gray-200 px-3 text-sm outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-100"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <button
              onClick={onManualDispatch}
              disabled={isBusy}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Send size={16} className={busyMode === 'manual' ? 'animate-spin' : ''} />
              {busyMode === 'manual'
                ? t('admin.bookings.dispatchSending', 'Sending...')
                : t('admin.bookings.dispatchSendToDriver', 'Send to driver')}
            </button>

            <button
              onClick={onAutoDispatch}
              disabled={isBusy}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-md border border-gray-200 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw size={16} className={busyMode === 'auto' ? 'animate-spin' : ''} />
              {busyMode === 'auto'
                ? t('admin.bookings.dispatchSearching', 'Searching...')
                : t('admin.bookings.dispatchAutoSearch', 'Auto search')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function RoutePreview({ ride, expanded = false }: { ride: any; expanded?: boolean }) {
  return (
    <div className={`space-y-2 ${expanded ? '' : 'text-xs'}`}>
      <RouteLine color="bg-emerald-500" text={ride.pickupAddress || '-'} />
      {ride.stopAddress && <RouteLine color="bg-amber-500" text={ride.stopAddress} />}
      <RouteLine color="bg-red-500" text={ride.dropoffAddress || '-'} />
    </div>
  );
}

function RouteLine({ color, text }: { color: string; text: string }) {
  return (
    <div className="flex items-start gap-2 text-gray-600">
      <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${color}`} />
      <span className="line-clamp-1" title={text}>{text}</span>
    </div>
  );
}

function InfoBox({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
      <div className="text-xs text-gray-500">{label}</div>
      <div className="mt-1 text-sm font-semibold text-gray-950">{value}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  return (
    <span className={`inline-flex rounded-md border px-2 py-1 text-xs font-medium ${statusStyles[status] || statusStyles.PENDING}`}>
      {formatStatus(status)}
    </span>
  );
}

function PaymentBadge({ ride }: { ride: any }) {
  const paid = ride.paymentStatus === 'PAID';
  return (
    <div className="space-y-1">
      <span className={`inline-flex rounded-md border px-2 py-1 text-xs font-medium ${paid ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-amber-200 bg-amber-50 text-amber-700'}`}>
        {paid ? 'PAID' : ride.paymentStatus || 'UNPAID'}
      </span>
      <div className="flex items-center gap-1 text-xs text-gray-500">
        <CreditCard size={12} />
        {String(ride.paymentMethod || 'N/A').toLowerCase()}
      </div>
    </div>
  );
}

function ActionButton({ label, icon, onClick, danger = false }: { label: string; icon: React.ReactNode; onClick: () => void; danger?: boolean }) {
  return (
    <button onClick={onClick} className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-white ${danger ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
      {icon}
      {label}
    </button>
  );
}

function getBookingActions(ride: any, t: (path: string) => string) {
  const actions: Array<{ key: string; label: string; Icon: any }> = [];
  const hasDriver = Boolean(ride.driverId || ride.driver);

  if (ride.status === 'PENDING') {
    actions.push({ key: 'CONFIRM', label: t('admin.common.confirm'), Icon: CheckCircle });
  }

  // Assign a driver when the ride is confirmed but no driver is assigned yet
  if (ride.status === 'CONFIRMED' && !hasDriver) {
    actions.push({ key: 'DISPATCH', label: t('admin.bookings.assignDriver'), Icon: Send });
  }

  // Remove the current driver when assigned but the passenger hasn't been picked up
  if (hasDriver && ['CONFIRMED', 'DISPATCHED', 'ONGOING'].includes(ride.status)) {
    actions.push({ key: 'UNASSIGN', label: t('admin.bookings.removeDriver'), Icon: UserX });
  }

  if (ride.paymentStatus !== 'PAID' && !['CANCELED', 'REFUNDED'].includes(ride.status)) {
    actions.push({ key: 'MARK_PAID', label: t('admin.bookings.markPaid'), Icon: CreditCard });
  }

  if (['DISPATCHED', 'ONGOING', 'PICKED_UP'].includes(ride.status)) {
    actions.push({ key: 'DELIVERED', label: t('admin.bookings.delivered'), Icon: CheckCircle });
  }

  if (ride.status === 'DELIVERED') {
    actions.push({ key: 'COMPLETE', label: t('admin.bookings.complete'), Icon: CheckCircle });
  }

  if (ride.status === 'COMPLETED') {
    actions.push({ key: 'REFUNDING', label: t('admin.bookings.refundProgress'), Icon: RefreshCw });
  }

  if (ride.status === 'REFUNDING') {
    actions.push({ key: 'REFUNDED', label: t('admin.bookings.markRefunded'), Icon: CheckCircle });
  }

  if (!['CANCELED', 'COMPLETED', 'REFUNDED'].includes(ride.status)) {
    actions.push({ key: 'CANCEL', label: t('admin.common.cancel'), Icon: XCircle });
  }

  return actions;
}

function displayName(ride: any) {
  const name = `${ride.user?.firstName || ''} ${ride.user?.lastName || ''}`.trim();
  return name || ride.passengerName || ride.riderName || '-';
}

function driverName(ride: any) {
  const d = ride.driver;
  const name = d ? `${d.drFname || ''} ${d.drLname || ''}`.trim() : '';
  return name || '-';
}

function driverPhone(ride: any) {
  return ride.driver?.drPhone || '';
}

function driverCar(ride: any) {
  return ride.driver?.car || ride.car || '';
}

function formatStatus(status: string) {
  return String(status || '').replace(/_/g, ' ');
}

function formatDate(value: string, language: string) {
  if (!value) return '-';
  return new Date(value).toLocaleDateString(language === 'ar' ? 'ar' : language === 'dk' ? 'da-DK' : 'en-US');
}

function formatTime(value: string, language: string) {
  if (!value) return '-';
  return new Date(value).toLocaleTimeString(language === 'ar' ? 'ar' : language === 'dk' ? 'da-DK' : 'en-US', { hour: '2-digit', minute: '2-digit' });
}
