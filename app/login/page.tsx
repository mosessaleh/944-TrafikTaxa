"use client";
import { useState, useEffect } from 'react';
import Link from 'next/link';
import { makeT, readClientLang, type SiteLang } from '@/lib/site-dictionary';

interface LoginInput {
  email: string;
  password: string;
  username?: string;
}

export default function LoginPage(){
  const [lang, setLang] = useState<SiteLang>('dk');
  const [loginType, setLoginType] = useState<'user' | 'partner'>('user');
  const [f,setF]=useState<LoginInput>({email:'',password:''});
  const [err,setErr]=useState('');
  const [submitting,setSubmitting]=useState(false);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});

  useEffect(() => { setLang(readClientLang()); }, []);
  const t = makeT(lang);

  async function onSubmit(e:React.FormEvent){
    e.preventDefault(); setErr(''); setValidationErrors({}); setSubmitting(true);

    if (loginType === 'user') {
      if (!f.email || !f.password) {
        setValidationErrors({
          email: f.email ? '' : t('login.emailRequired'),
          password: f.password ? '' : t('login.passwordRequired')
        });
        setSubmitting(false);
        return;
      }
    } else {
      if (!f.username || !f.password) {
        setValidationErrors({
          username: f.username ? '' : t('login.usernameRequired'),
          password: f.password ? '' : t('login.passwordRequired')
        });
        setSubmitting(false);
        return;
      }
    }

    const payload = loginType === 'user'
      ? { email: f.email, password: f.password, type: 'user' }
      : { username: f.username, password: f.password, type: 'partner' };

    const res = await fetch('/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload), credentials:'include' });
    const j = await res.json(); setSubmitting(false);
    if(!j.ok){ setErr(j.error||t('login.loginFailed')); return; }
    window.location.href = j.next || '/';
  }

  const inputClass = "w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400";

  return (
    <div className="mx-auto max-w-md py-10">
      <div className="rounded-3xl border border-slate-200 bg-white p-8 shadow-xl">
        <h1 className="text-3xl font-bold text-slate-900">{t('login.title')}</h1>

        {/* Login Type Tabs */}
        <div className="mt-6 grid grid-cols-2 gap-1 rounded-2xl bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => setLoginType('user')}
            className={`rounded-xl px-4 py-2 text-sm font-medium transition-colors ${
              loginType === 'user'
                ? 'bg-amber-400 text-slate-950'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {t('login.userLogin')}
          </button>
          <button
            type="button"
            onClick={() => setLoginType('partner')}
            className={`rounded-xl px-4 py-2 text-sm font-medium transition-colors ${
              loginType === 'partner'
                ? 'bg-amber-400 text-slate-950'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {t('login.partnerLogin')}
          </button>
        </div>

        <form onSubmit={onSubmit} className="mt-6 grid gap-4">
          {loginType === 'user' ? (
            <div className="grid gap-1">
              <input className={inputClass} placeholder={t('login.email')} value={f.email} onChange={e=>setF({...f,email:e.target.value})} />
              {validationErrors.email && <span className="text-red-600 text-sm">{validationErrors.email}</span>}
            </div>
          ) : (
            <div className="grid gap-1">
              <input className={inputClass} placeholder={t('login.username')} value={f.username || ''} onChange={e=>setF({...f,username:e.target.value})} />
              {validationErrors.username && <span className="text-red-600 text-sm">{validationErrors.username}</span>}
            </div>
          )}
          <div className="grid gap-1">
            <input className={inputClass} placeholder={t('login.password')} type="password" value={f.password} onChange={e=>setF({...f,password:e.target.value})} />
            {validationErrors.password && <span className="text-red-600 text-sm">{validationErrors.password}</span>}
          </div>
          <button
            disabled={submitting}
            className="rounded-2xl bg-amber-400 px-5 py-3 font-bold text-slate-950 transition-colors hover:bg-amber-300 disabled:opacity-60"
          >
            {submitting ? t('login.loggingIn') : t('login.loginBtn')}
          </button>
          {err && <p className="text-red-600 text-sm">{err}</p>}
        </form>

        {loginType === 'user' && (
          <p className="mt-5 text-sm text-slate-600">
            {t('login.noAccount')}{' '}
            <Link href="/register" className="font-medium text-amber-600 underline underline-offset-4 hover:text-amber-700">
              {t('login.createOne')}
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}
