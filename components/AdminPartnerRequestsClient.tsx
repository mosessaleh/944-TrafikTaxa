"use client";
import { useState, useEffect, useCallback } from 'react';
import { ClipboardList, Check, X } from 'lucide-react';

const TYPE_LABELS: Record<string, string> = {
  add_driver: 'Add driver',
  update_driver: 'Update driver',
  add_vehicle: 'Add vehicle',
  update_vehicle: 'Update vehicle',
  company_update: 'Company data update',
  other: 'Other',
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  PENDING: { label: 'New', cls: 'bg-amber-100 text-amber-700' },
  COMPLETED: { label: 'Completed', cls: 'bg-green-100 text-green-800' },
  REJECTED: { label: 'Rejected', cls: 'bg-red-100 text-red-800' },
};

export default function AdminPartnerRequestsClient() {
  const [requests, setRequests] = useState<any[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('PENDING');
  const [companySearch, setCompanySearch] = useState('');
  const [sort, setSort] = useState('newest');
  const [note, setNote] = useState('');
  const [processingId, setProcessingId] = useState<number | null>(null);

  const load = useCallback(() => {
    const params = new URLSearchParams();
    if (statusFilter !== 'ALL') params.set('status', statusFilter);
    if (companySearch) params.set('company', companySearch);
    params.set('sort', sort);
    fetch(`/api/admin/partner-requests?${params.toString()}`)
      .then((r) => r.json())
      .then((d) => {
        setRequests(d.requests || []);
        setPendingCount(d.pendingCount || 0);
      })
      .finally(() => setLoading(false));
  }, [statusFilter, companySearch, sort]);

  useEffect(() => { load(); }, [load]);

  const process = async (id: number, status: 'COMPLETED' | 'REJECTED') => {
    setProcessingId(id);
    try {
      const res = await fetch('/api/admin/partner-requests', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, status, adminNote: note }),
      });
      const j = await res.json();
      if (j.ok) {
        setNote('');
        load();
      } else {
        alert(j.error || 'Failed to process request');
      }
    } catch (e: any) {
      alert(e?.message || 'Failed to process request');
    } finally {
      setProcessingId(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
            <ClipboardList size={24} className="text-gray-500" />
            Partner Requests
            {pendingCount > 0 && (
              <span className="inline-flex items-center justify-center min-w-[26px] h-6 px-2 rounded-full bg-amber-400 text-slate-950 text-xs font-bold">
                {pendingCount}
              </span>
            )}
          </h1>
          <p className="text-sm text-gray-500 mt-1">Requests submitted by partner companies.</p>
        </div>

        <div className="flex gap-2 flex-wrap">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="PENDING">New (unprocessed)</option>
            <option value="ALL">All statuses</option>
            <option value="COMPLETED">Completed</option>
            <option value="REJECTED">Rejected</option>
          </select>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          >
            <option value="newest">Newest first</option>
            <option value="companyName">Sort by company name</option>
            <option value="oldest">Oldest first</option>
          </select>
          <input
            value={companySearch}
            onChange={(e) => setCompanySearch(e.target.value)}
            placeholder="Filter by company name..."
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
          />
        </div>
      </div>

      {loading ? (
        <div className="text-center py-10">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-amber-400 mx-auto" />
        </div>
      ) : requests.length === 0 ? (
        <div className="text-center py-10 text-gray-500">No requests found.</div>
      ) : (
        <div className="grid gap-4">
          {requests.map((r) => (
            <div key={r.id} className="bg-white border border-gray-200 rounded-2xl p-5 shadow-sm">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-semibold text-gray-900">#{r.id}</span>
                    <span className="text-sm text-gray-700">{r.companyName}</span>
                    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${STATUS_BADGE[r.status]?.cls || ''}`}>
                      {STATUS_BADGE[r.status]?.label || r.status}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-gray-400">
                    {TYPE_LABELS[r.type] || r.type} · {new Date(r.createdAt).toLocaleString()}
                  </div>
                  <div className="mt-2 font-medium text-gray-900">{r.subject}</div>
                  <p className="mt-1 text-sm text-gray-600 whitespace-pre-wrap">{r.message}</p>
                </div>
              </div>

              {r.status === 'PENDING' ? (
                <div className="mt-4 grid gap-2">
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="Note to company (optional)"
                    className="border border-gray-300 rounded-lg px-3 py-2 text-sm"
                  />
                  <div className="flex gap-2">
                    <button
                      onClick={() => process(r.id, 'COMPLETED')}
                      disabled={processingId === r.id}
                      className="inline-flex items-center gap-1 px-4 py-2 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <Check size={15} /> {processingId === r.id ? 'Processing...' : 'Complete'}
                    </button>
                    <button
                      onClick={() => process(r.id, 'REJECTED')}
                      disabled={processingId === r.id}
                      className="inline-flex items-center gap-1 px-4 py-2 rounded-lg bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      <X size={15} /> {processingId === r.id ? 'Processing...' : 'Reject'}
                    </button>
                  </div>
                </div>
              ) : r.adminNote ? (
                <div className="mt-3 text-sm text-gray-600 bg-gray-50 rounded-lg px-3 py-2">
                  <span className="text-gray-500">Note:</span> {r.adminNote}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
