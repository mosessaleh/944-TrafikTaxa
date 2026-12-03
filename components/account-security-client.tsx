"use client";
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import dkMessages from '../messages/dk.json';
import enMessages from '../messages/en.json';

function useTranslations(language: string) {
  const t = (key: string) => {
    const keys = key.split('.');
    const messages = language === 'dk' ? dkMessages : enMessages;
    let value: any = messages;
    for (const k of keys) {
      value = value?.[k];
    }
    return value || key;
  };
  return t;
}

export default function AccountSecurityClient({ language = 'dk' }: { language?: string }) {
  const router = useRouter();
  const t = useTranslations(language);

  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwMsg, setPwMsg] = useState('');
  const [pwErr, setPwErr] = useState('');
  const [pwLoading, setPwLoading] = useState(false);

  const [deletePw, setDeletePw] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);

  async function onChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setPwMsg('');
    setPwErr('');
    if (newPw.length < 8) { setPwErr(t('account.password.tooShort')); return; }
    if (!/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/.test(newPw)) { setPwErr(t('account.password.strength')); return; }
    if (newPw !== confirmPw) { setPwErr(t('account.password.mismatch')); return; }
    setPwLoading(true);
    try {
      const res = await fetch('/api/profile/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw }),
      });
      const j = await res.json();
      if (!j.ok) {
        setPwErr(j.error === 'incorrect' ? t('account.password.incorrect') : (j.error || t('account.password.failed')));
        return;
      }
      setPwMsg(t('account.password.success'));
      setCurrentPw('');
      setNewPw('');
      setConfirmPw('');
    } catch {
      setPwErr(t('account.password.failed'));
    } finally {
      setPwLoading(false);
    }
  }

  async function onDeleteAccount() {
    if (!confirm(t('account.delete.confirmPrompt'))) return;
    setDeleteLoading(true);
    try {
      const res = await fetch('/api/profile/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ password: deletePw }),
      });
      const j = await res.json();
      if (!j.ok) {
        alert(j.error === 'incorrect' ? t('account.delete.incorrect') : (j.error || t('account.delete.failed')));
        setDeleteLoading(false);
        return;
      }
      router.push('/');
    } catch {
      alert(t('account.delete.failed'));
      setDeleteLoading(false);
    }
  }

  const inputClass = 'w-full rounded-xl border border-slate-300 px-4 py-2.5 text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-400';

  return (
    <div className="grid gap-6">
      <section className="rounded-2xl border border-slate-200 p-6">
        <h2 className="text-xl font-semibold text-slate-800">{t('account.password.title')}</h2>
        <form onSubmit={onChangePassword} className="mt-4 grid max-w-md gap-3">
          <label className="grid gap-1">
            <span className="text-sm text-gray-600">{t('account.password.current')}</span>
            <input type="password" className={inputClass} value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-gray-600">{t('account.password.new')}</span>
            <input type="password" className={inputClass} value={newPw} onChange={(e) => setNewPw(e.target.value)} required />
          </label>
          <label className="grid gap-1">
            <span className="text-sm text-gray-600">{t('account.password.confirm')}</span>
            <input type="password" className={inputClass} value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)} required />
          </label>
          <button disabled={pwLoading} className="w-fit rounded-2xl bg-amber-400 px-5 py-2.5 font-medium text-slate-950 hover:bg-amber-300 disabled:opacity-50">
            {pwLoading ? t('account.password.saving') : t('account.password.save')}
          </button>
          {pwMsg && <p className="text-sm text-green-600">{pwMsg}</p>}
          {pwErr && <p className="text-sm text-red-600">{pwErr}</p>}
        </form>
      </section>

      <section className="rounded-2xl border border-red-200 bg-red-50/50 p-6">
        <h2 className="text-xl font-semibold text-red-700">{t('account.delete.title')}</h2>
        <p className="mt-2 max-w-lg text-sm text-slate-600">{t('account.delete.description')}</p>
        <div className="mt-4 flex max-w-md flex-col gap-3 sm:flex-row">
          <input
            type="password"
            className={inputClass}
            placeholder={t('account.delete.confirmPassword')}
            value={deletePw}
            onChange={(e) => setDeletePw(e.target.value)}
          />
          <button
            onClick={onDeleteAccount}
            disabled={deleteLoading || !deletePw}
            className="whitespace-nowrap rounded-2xl bg-red-600 px-5 py-2.5 font-medium text-white hover:bg-red-700 disabled:opacity-50"
          >
            {deleteLoading ? t('account.delete.deleting') : t('account.delete.button')}
          </button>
        </div>
      </section>
    </div>
  );
}
