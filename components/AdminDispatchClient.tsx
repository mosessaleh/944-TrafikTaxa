"use client";
import { useState, useEffect, useCallback } from 'react';
import { RefreshCw, Truck, UserCheck, Clock, Inbox, Send } from 'lucide-react';

type Tab = 'unassigned' | 'assigned' | 'active';

function since(ts: string | null | undefined): string {
  if (!ts) return '—';
  const diff = Date.now() - new Date(ts).getTime();
  if (diff < 0) return 'now';
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function timeFor(ride: any, tab: Tab): string | null {
  if (tab === 'unassigned') return ride.createdAt;
  if (tab === 'assigned') return ride.dispatchedAt || ride.createdAt;
  if (ride.status === 'COMPLETED') return ride.droppedAt;
  if (ride.status === 'PICKED_UP') return ride.pickedAt;
  return ride.acceptedAt;
}

export default function AdminDispatchClient() {
  const [tab, setTab] = useState<Tab>('unassigned');
  const [data, setData] = useState<any>(null);
  const [selected, setSelected] = useState<any>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(() => {
    fetch('/api/admin/dispatch/monitor', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => setData(d))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    const poll = setInterval(load, 5000);
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => {
      clearInterval(poll);
      clearInterval(t);
    };
  }, [load]);

  const assign = async (ride: any) => {
    const driverId = window.prompt(`Assign ride #${ride.id} to driver ID:`);
    if (!driverId) return;
    const res = await fetch('/api/admin/bookings/dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: ride.id, mode: 'manual', driverId: Number(driverId) }),
    });
    const j = await res.json();
    if (j.ok) load();
    else alert(j.error || 'Failed to assign');
  };

  const unassign = async (ride: any) => {
    if (!window.confirm(`Unassign ride #${ride.id}?`)) return;
    const res = await fetch('/api/admin/dispatch/monitor', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rideId: ride.id, action: 'unassign' }),
    });
    const j = await res.json();
    if (j.ok) load();
    else alert(j.error || 'Failed to unassign');
  };

  const unassigned = data?.unassigned || [];
  const assigned = data?.assigned || [];
  const active = data?.active || [];
  const availableDrivers = data?.availableDrivers ?? 0;

  const tabs = [
    { key: 'unassigned' as Tab, label: 'Unassigned', icon: Inbox, count: unassigned.length },
    { key: 'assigned' as Tab, label: 'Assigned', icon: Send, count: assigned.length },
    { key: 'active' as Tab, label: 'Active', icon: Clock, count: active.length },
  ];

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Dispatch Monitor</h1>
          <p className="text-sm text-gray-500 mt-1">
            Available drivers: <strong>{availableDrivers}</strong> · auto-refreshes every 5s
          </p>
        </div>
        <button onClick={load} className="inline-flex items-center gap-1 px-3 py-2 text-sm border border-gray-300 rounded-lg hover:bg-gray-50">
          <RefreshCw size={15} /> Refresh
        </button>
      </div>

      <div className="inline-flex rounded-xl bg-gray-100 p-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
              tab === t.key ? 'bg-amber-400 text-slate-950' : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            <t.icon size={16} />
            {t.label}
            <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full bg-black/10 text-xs font-bold">
              {t.count}
            </span>
          </button>
        ))}
      </div>

      <div className="bg-white border border-gray-200 rounded-2xl shadow-sm overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-gray-50 text-left text-gray-600">
            <tr>
              <th className="px-4 py-3 font-medium">#</th>
              <th className="px-4 py-3 font-medium">Route</th>
              {tab === 'assigned' || tab === 'active' ? <th className="px-4 py-3 font-medium">Driver</th> : null}
              {tab === 'unassigned' ? <th className="px-4 py-3 font-medium">Reason</th> : null}
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium text-right">Price</th>
              <th className="px-4 py-3 font-medium">Since</th>
              <th className="px-4 py-3 font-medium text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {tab === 'unassigned' && unassigned.map((r: any) => (
              <tr key={r.id} onClick={() => setSelected(r)} className="cursor-pointer hover:bg-amber-50">
                <td className="px-4 py-2.5 text-gray-500">{r.id}</td>
                <td className="px-4 py-2.5 text-gray-900 max-w-[260px] truncate">{r.pickupAddress} → {r.dropoffAddress}</td>
                <td className="px-4 py-2.5 text-gray-600">{r.reason}</td>
                <td className="px-4 py-2.5">
                  <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${r.status === 'PENDING' ? 'bg-yellow-100 text-yellow-700' : 'bg-blue-100 text-blue-700'}`}>
                    {r.status}
                  </span>
                </td>
                <td className="px-4 py-2.5 text-gray-900 text-right">{Number(r.price || 0).toFixed(0)} DKK</td>
                <td className="px-4 py-2.5 text-gray-500">{since(timeFor(r, tab))}</td>
                <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                  <button onClick={() => assign(r)} className="px-3 py-1 text-xs font-medium text-white bg-green-600 rounded-lg hover:bg-green-700">Assign</button>
                </td>
              </tr>
            ))}

            {tab === 'assigned' && assigned.map((r: any) => (
              <tr key={r.id} onClick={() => setSelected(r)} className="cursor-pointer hover:bg-amber-50">
                <td className="px-4 py-2.5 text-gray-500">{r.id}</td>
                <td className="px-4 py-2.5 text-gray-900 max-w-[240px] truncate">{r.pickupAddress} → {r.dropoffAddress}</td>
                <td className="px-4 py-2.5 text-gray-900">#{r.driverId} {r.driverName}</td>
                <td className="px-4 py-2.5">
                  <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-purple-100 text-purple-700">Sent</span>
                </td>
                <td className="px-4 py-2.5 text-gray-900 text-right">{Number(r.price || 0).toFixed(0)} DKK</td>
                <td className="px-4 py-2.5 text-gray-500">{since(timeFor(r, tab))}</td>
                <td className="px-4 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
                  <button onClick={() => unassign(r)} className="px-3 py-1 text-xs font-medium text-red-600 border border-red-200 rounded-lg hover:bg-red-50">Unassign</button>
                </td>
              </tr>
            ))}

            {tab === 'active' && active.map((r: any) => (
              <tr key={r.id} onClick={() => setSelected(r)} className="cursor-pointer hover:bg-amber-50">
                <td className="px-4 py-2.5 text-gray-500">{r.id}</td>
                <td className="px-4 py-2.5 text-gray-900 max-w-[240px] truncate">{r.pickupAddress} → {r.dropoffAddress}</td>
                <td className="px-4 py-2.5 text-gray-900">#{r.driverId} {r.driverName}</td>
                <td className="px-4 py-2.5">
                  <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                    r.status === 'COMPLETED' ? 'bg-green-100 text-green-700' : r.status === 'PICKED_UP' ? 'bg-cyan-100 text-cyan-700' : 'bg-blue-100 text-blue-700'
                  }`}>{r.status}</span>
                </td>
                <td className="px-4 py-2.5 text-gray-900 text-right">{Number(r.price || 0).toFixed(0)} DKK</td>
                <td className="px-4 py-2.5 text-gray-500">{since(timeFor(r, tab))}</td>
                <td className="px-4 py-2.5 text-right">—</td>
              </tr>
            ))}

            {((tab === 'unassigned' && unassigned.length === 0) ||
              (tab === 'assigned' && assigned.length === 0) ||
              (tab === 'active' && active.length === 0)) && (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-gray-500">No rides in this tab.</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {selected && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onClick={() => setSelected(null)}>
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between mb-4">
              <div>
                <h3 className="text-lg font-bold text-gray-900">Ride #{selected.id}</h3>
                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
                  selected.status === 'COMPLETED' ? 'bg-green-100 text-green-700' : selected.status === 'PENDING' ? 'bg-yellow-100 text-yellow-700' : 'bg-blue-100 text-blue-700'
                }`}>{selected.status}</span>
              </div>
              <button onClick={() => setSelected(null)} className="text-gray-400 hover:text-gray-600 text-xl leading-none">×</button>
            </div>
            <div className="grid gap-2 text-sm">
              <Row label="Pickup" value={selected.pickupAddress} />
              {selected.stopAddress && <Row label="Stop" value={selected.stopAddress} />}
              <Row label="Dropoff" value={selected.dropoffAddress} />
              <Row label="Price" value={`${Number(selected.price || 0).toFixed(2)} DKK`} />
              <Row label="Payment" value={`${selected.paymentMethod || '—'} (${selected.paymentStatus})`} />
              {selected.driverId && <Row label="Driver" value={`#${selected.driverId} ${selected.driverName || ''}`} />}
              <Row label="Scheduled" value={selected.scheduled ? 'Yes' : 'No'} />
              {selected.pickupTime && <Row label="Pickup time" value={new Date(selected.pickupTime).toLocaleString()} />}
              <Row label="Booked" value={selected.createdAt ? new Date(selected.createdAt).toLocaleString() : '—'} />
              <Row label="Dispatched" value={selected.dispatchedAt ? new Date(selected.dispatchedAt).toLocaleString() : '—'} />
              <Row label="Accepted" value={selected.acceptedAt ? new Date(selected.acceptedAt).toLocaleString() : '—'} />
              <Row label="Picked up" value={selected.pickedAt ? new Date(selected.pickedAt).toLocaleString() : '—'} />
              <Row label="Dropped off" value={selected.droppedAt ? new Date(selected.droppedAt).toLocaleString() : '—'} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 border-b border-gray-100 pb-1.5">
      <span className="text-gray-500 shrink-0">{label}</span>
      <span className="font-medium text-gray-900 text-right">{value}</span>
    </div>
  );
}
