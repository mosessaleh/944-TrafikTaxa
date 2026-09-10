"use client";
import { useState, useEffect } from 'react';
import Link from 'next/link';
import { useAdminTranslations } from '@/components/admin-i18n';
import { ArrowLeft, Gavel, CheckCircle, XCircle } from 'lucide-react';

export const dynamic = 'force-dynamic';

export default function AdminCancellations() {
  const { t } = useAdminTranslations();
  const [disputes, setDisputes] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [authorized, setAuthorized] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notesMap, setNotesMap] = useState<Record<number, string>>({});

  const loadDisputes = async () => {
    try {
      setError(null);
      const response = await fetch('/api/admin/cancellations');
      if (response.ok) {
        const data = await response.json();
        setDisputes(data.disputes || []);
        setAuthorized(true);
      } else {
        const errorData = await response.json().catch(() => ({}));
        setError(`Error ${response.status}: ${errorData.error || t('admin.cancellations.loadFailed')}`);
        setAuthorized(false);
      }
    } catch (e) {
      setError(t('admin.cancellations.loadFailed'));
      setAuthorized(false);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDisputes();
  }, []);

  const applyDecision = async (id: number, decision: 'APPROVED' | 'REJECTED') => {
    const res = await fetch(`/api/admin/cancellations/${id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, notes: notesMap[id] || '' }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(body.error || t('admin.cancellations.updateFailed'));
      return;
    }
    await loadDisputes();
  };

  if (loading) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-bold text-gray-900">{t('admin.cancellations.title')}</h1>
        <p className="text-gray-500 text-sm mt-1">Loading...</p>
      </div>
    );
  }

  if (!authorized) {
    return (
      <div className="max-w-xl mx-auto grid gap-4">
        <h1 className="text-3xl font-bold">Admin</h1>
        <div className="border rounded-2xl p-4 bg-yellow-50 text-yellow-900">
          <div className="font-semibold">Access restricted</div>
          <div className="text-sm mt-1">You must be an administrator to view this page.</div>
          <div className="mt-3"><Link href="/" className="underline">Go back home</Link></div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t('admin.cancellations.title')}</h1>
          <p className="text-gray-500 text-sm mt-1">{t('admin.cancellations.subtitle')}</p>
        </div>
        <Link
          href="/admin"
          className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors text-sm font-medium shadow-sm"
        >
          <ArrowLeft size={16} />
          Back to Dashboard
        </Link>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="border-b border-gray-100 px-6 py-4 flex items-center gap-2 text-sm font-medium text-gray-700">
          <Gavel size={16} className="text-gray-400" />
          {t('admin.cancellations.title')}
        </div>

        {disputes.length === 0 ? (
          <div className="p-10 text-center text-gray-400 text-sm">{t('admin.cancellations.empty')}</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-500 uppercase text-xs">
                <tr>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.ride')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.driver')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.price')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.driverDistance')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.rideDuration')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.status')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.createdAt')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('admin.cancellations.decision')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {disputes.map((d: any) => (
                  <tr key={d.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3 font-medium text-gray-900">#{d.rideId}</td>
                    <td className="px-4 py-3 text-gray-700">{d.driverName || d.driverId}</td>
                    <td className="px-4 py-3 text-gray-700">{d.ridePrice != null ? `${d.ridePrice} DKK` : '-'}</td>
                    <td className="px-4 py-3 text-gray-700">{d.driverDistanceMin != null ? `${d.driverDistanceMin} min` : '-'}</td>
                    <td className="px-4 py-3 text-gray-700">{d.rideDurationMin != null ? `${d.rideDurationMin} min` : '-'}</td>
                    <td className="px-4 py-3">
                      {d.status === 'OPEN' && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-yellow-50 text-yellow-700 text-xs font-medium">
                          {t('admin.cancellations.open')}
                        </span>
                      )}
                      {d.status === 'APPROVED' && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-green-50 text-green-700 text-xs font-medium">
                          {t('admin.cancellations.approved')}
                        </span>
                      )}
                      {d.status === 'REJECTED' && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-red-50 text-red-700 text-xs font-medium">
                          {t('admin.cancellations.rejected')}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-500">
                      {new Date(d.createdAt).toLocaleString()}
                    </td>
                    <td className="px-4 py-3">
                      {d.status === 'OPEN' ? (
                        <div className="flex flex-col gap-2 min-w-[180px]">
                          <input
                            className="border border-gray-200 rounded-md px-2 py-1 text-xs"
                            placeholder={t('admin.cancellations.notesPlaceholder')}
                            value={notesMap[d.id] || ''}
                            onChange={(e) => setNotesMap((prev) => ({ ...prev, [d.id]: e.target.value }))}
                          />
                          <div className="flex gap-2">
                            <button
                              onClick={() => applyDecision(d.id, 'APPROVED')}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-green-600 text-white text-xs font-medium hover:bg-green-700"
                            >
                              <CheckCircle size={12} />
                              {t('admin.cancellations.approve')}
                            </button>
                            <button
                              onClick={() => applyDecision(d.id, 'REJECTED')}
                              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700"
                            >
                              <XCircle size={12} />
                              {t('admin.cancellations.reject')}
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="text-xs text-gray-500">
                          {d.adminNotes ? <div className="mb-1">{d.adminNotes}</div> : null}
                          {d.resolvedAt ? (
                            <div>{t('admin.cancellations.resolvedAt')}: {new Date(d.resolvedAt).toLocaleString()}</div>
                          ) : null}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
