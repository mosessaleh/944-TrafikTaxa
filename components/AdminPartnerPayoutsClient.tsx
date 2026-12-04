"use client";
import { useState, useEffect, useCallback } from 'react';
import { Check, Wallet } from 'lucide-react';

export default function AdminPartnerPayoutsClient() {
  const [pending, setPending] = useState<any[]>([]);
  const [history, setHistory] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [processingId, setProcessingId] = useState<number | null>(null);

  const load = useCallback(() => {
    fetch('/api/admin/partner-payouts', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => {
        setPending(d.pending || []);
        setHistory(d.history || []);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  const confirm = async (p: any) => {
    const net = Number(p.netAmount).toFixed(2);
    const fee = Number(p.settlementFee || 0);
    let msg = `Confirm payment of ${net} DKK to ${p.companyName} for ${p.period}?`;
    if (p.settlementType === 'EARLY') {
      msg = `EARLY SETTLEMENT for ${p.companyName} (${p.period}).\n\nA fee of ${fee.toFixed(2)} DKK will be charged.\nNet amount to pay: ${net} DKK.\n\nDo you want to continue?`;
    }
    if (!window.confirm(msg)) {
      return;
    }
    setProcessingId(p.partnerId);
    try {
      const res = await fetch('/api/admin/partner-payouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ partnerId: p.partnerId, period: p.period, settlementType: p.settlementType }),
      });
      const j = await res.json();
      if (j.ok) {
        load();
      } else {
        alert(j.error || 'Failed to confirm payment');
      }
    } catch (e: any) {
      alert(e?.message || 'Failed to confirm payment');
    } finally {
      setProcessingId(null);
    }
  };

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2">
          <Wallet size={24} className="text-gray-500" />
          Partner Payouts
        </h1>
        <p className="text-sm text-gray-500 mt-1">Settle monthly partner payouts (previous month, minus commission).</p>
      </div>

      {/* Pending */}
      <section>
        <h2 className="text-lg font-semibold text-gray-900 mb-3">Pending payouts</h2>
        {loading ? (
          <div className="text-center py-8">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-amber-400 mx-auto" />
          </div>
        ) : pending.length === 0 ? (
          <div className="bg-white border border-gray-200 rounded-2xl p-8 text-center text-gray-500">
            No pending payouts for this period.
          </div>
        ) : (
          <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr>
                  <th className="px-4 py-3 font-medium">Company</th>
                  <th className="px-4 py-3 font-medium">Period</th>
                  <th className="px-4 py-3 font-medium">Type</th>
                  <th className="px-4 py-3 font-medium text-right">Gross</th>
                  <th className="px-4 py-3 font-medium text-right">Fee</th>
                  <th className="px-4 py-3 font-medium text-right">Net</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {pending.map((p) => (
                  <tr key={p.partnerId}>
                    <td className="px-4 py-3 font-medium text-gray-900">{p.companyName}</td>
                    <td className="px-4 py-3 text-gray-600">{p.period}</td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${p.settlementType === 'EARLY' ? 'bg-orange-100 text-orange-700' : 'bg-blue-100 text-blue-700'}`}>
                        {p.settlementType === 'EARLY' ? 'Early' : 'Regular'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-gray-900 text-right">{Number(p.grossEarnings).toFixed(2)} DKK</td>
                    <td className="px-4 py-3 text-gray-600 text-right">{Number(p.settlementFee || 0) > 0 ? `-${Number(p.settlementFee).toFixed(2)} DKK` : '—'}</td>
                    <td className="px-4 py-3 text-gray-900 text-right font-semibold">{Number(p.netAmount).toFixed(2)} DKK</td>
                    <td className="px-4 py-3 text-right">
                      <button
                        onClick={() => confirm(p)}
                        disabled={processingId === p.partnerId}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Check size={15} />
                        {processingId === p.partnerId ? 'Confirming...' : 'Confirm payment'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* History */}
      <section>
        <h2 className="text-lg font-semibold text-gray-900 mb-3">Paid history</h2>
        {history.length === 0 ? (
          <div className="bg-white border border-gray-200 rounded-2xl p-8 text-center text-gray-500">
            No payouts recorded yet.
          </div>
        ) : (
          <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-gray-600">
                <tr>
                  <th className="px-4 py-3 font-medium">Company</th>
                  <th className="px-4 py-3 font-medium">Period</th>
                  <th className="px-4 py-3 font-medium text-right">Net</th>
                  <th className="px-4 py-3 font-medium">Paid at</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="px-4 py-3 font-medium text-gray-900">{h.partner?.comName}</td>
                    <td className="px-4 py-3 text-gray-600">{h.period}</td>
                    <td className="px-4 py-3 text-gray-900 text-right font-semibold">{Number(h.netAmount).toFixed(2)} DKK</td>
                    <td className="px-4 py-3 text-gray-600">{new Date(h.paidAt).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
