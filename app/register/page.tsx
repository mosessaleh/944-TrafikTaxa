"use client";
import { useState, useEffect } from 'react';
import Link from 'next/link';
import { RegisterSchema } from '@/lib/validation';
import { makeT, readClientLang, type SiteLang } from '@/lib/site-dictionary';
import AddressAutocomplete from '@/components/address-autocomplete';

export default function RegisterPage(){
  const [lang, setLang] = useState<SiteLang>('dk');
  const [formData, setFormData] = useState({
    email: '',
    password: '',
    firstName: '',
    lastName: '',
    phone: '',
    address: '',
    acceptTerms: false,
  });
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  useEffect(() => { setLang(readClientLang()); }, []);
  const t = makeT(lang);
  const termsParts = t('register.termsText').split('{terms}');

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setFieldErrors({});
    setIsSubmitting(true);

    const validation = RegisterSchema.safeParse(formData);
    if (!validation.success) {
      const errors: Record<string, string> = {};
      validation.error.errors.forEach(err => {
        if (err.path[0]) errors[err.path[0] as string] = err.message;
      });
      setFieldErrors(errors);
      setIsSubmitting(false);
      return;
    }

    try {
      const response = await fetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        cache: 'no-store',
        body: JSON.stringify(formData)
      });

      let data: any = {};
      try {
        data = await response.json();
      } catch {
        data = { ok: response.ok };
      }

      if (!response.ok || !data.ok) {
        setError(data.error || t('register.registerFailed'));
        return;
      }

      const nextUrl = data.next || `/verify?email=${encodeURIComponent(formData.email)}`;
      window.location.href = nextUrl;
    } catch (ex: any) {
      setError(ex?.message || t('register.unexpectedError'));
    } finally {
      setTimeout(() => setIsSubmitting(false), 300);
    }
  }

  const updateField = (field: string, value: string | boolean) => {
    setFormData(prev => ({ ...prev, [field]: value }));
  };

  const inputClass =
    "w-full rounded-xl border border-slate-300 bg-white px-4 py-3 text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400";

  return (
    <div className="mx-auto max-w-2xl py-10">
      <div className="rounded-3xl border border-slate-200 bg-white p-8 shadow-xl">
        <h1 className="text-3xl font-bold text-slate-900">{t('register.title')}</h1>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          {/* Email */}
          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">
              {t('register.emailLabel')}
            </label>
            <input
              type="email"
              className={inputClass}
              value={formData.email}
              onChange={(e) => updateField('email', e.target.value)}
              placeholder="you@example.com"
              required
            />
            {fieldErrors.email && (
              <p className="mt-1 text-sm text-red-600">{fieldErrors.email}</p>
            )}
          </div>

          {/* Password */}
          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">
              {t('register.passwordLabel')}
            </label>
            <input
              type="password"
              className={inputClass}
              value={formData.password}
              onChange={(e) => updateField('password', e.target.value)}
              required
            />
            {fieldErrors.password && (
              <p className="mt-1 text-sm text-red-600">{fieldErrors.password}</p>
            )}
          </div>

          {/* Name Fields */}
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-sm font-medium text-slate-700">
                {t('register.firstName')}
              </label>
              <input
                type="text"
                className={inputClass}
                value={formData.firstName}
                onChange={(e) => updateField('firstName', e.target.value)}
                required
              />
              {fieldErrors.firstName && (
                <p className="mt-1 text-sm text-red-600">{fieldErrors.firstName}</p>
              )}
            </div>

            <div>
              <label className="mb-1 block text-sm font-medium text-slate-700">
                {t('register.lastName')}
              </label>
              <input
                type="text"
                className={inputClass}
                value={formData.lastName}
                onChange={(e) => updateField('lastName', e.target.value)}
                required
              />
              {fieldErrors.lastName && (
                <p className="mt-1 text-sm text-red-600">{fieldErrors.lastName}</p>
              )}
            </div>
          </div>

          {/* Phone */}
          <div>
            <label className="mb-1 block text-sm font-medium text-slate-700">
              {t('register.phone')}
            </label>
            <input
              type="tel"
              className={inputClass}
              value={formData.phone}
              onChange={(e) => updateField('phone', e.target.value)}
              required
            />
            {fieldErrors.phone && (
              <p className="mt-1 text-sm text-red-600">{fieldErrors.phone}</p>
            )}
          </div>

          {/* Address Field */}
          <div>
            <AddressAutocomplete
              label={t('register.address')}
              name="address"
              value={formData.address}
              onChange={(value) => updateField('address', value)}
              onSelect={(suggestion) => updateField('address', suggestion.text)}
              placeholder={t('register.addressPlaceholder')}
            />
            {fieldErrors.address && (
              <p className="mt-1 text-sm text-red-600">{fieldErrors.address}</p>
            )}
          </div>

          {/* Accept terms */}
          <div className="mt-2 flex items-start gap-2">
            <input
              id="acceptTerms"
              type="checkbox"
              className="mt-1 h-4 w-4 rounded border-slate-300 accent-amber-400"
              checked={formData.acceptTerms}
              onChange={(e) => updateField('acceptTerms', e.target.checked)}
            />
            <label htmlFor="acceptTerms" className="text-sm text-slate-600">
              {termsParts[0]}
              <Link href="/terms" className="font-medium text-amber-600 underline underline-offset-4 hover:text-amber-700">
                {t('register.termsLink')}
              </Link>
              {termsParts[1] ?? ''}
            </label>
          </div>

          {fieldErrors.acceptTerms && (
            <p className="mt-1 text-sm text-red-600">{fieldErrors.acceptTerms}</p>
          )}

          {/* Submit Button */}
          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full rounded-2xl bg-amber-400 px-4 py-3 font-bold text-slate-950 transition-colors hover:bg-amber-300 disabled:opacity-60"
          >
            {isSubmitting ? t('register.creating') : t('register.createBtn')}
          </button>
        </form>

        {error && (
          <div className="mt-4 rounded-xl border border-red-200 bg-red-50 p-3">
            <p className="text-sm text-red-600">{error}</p>
          </div>
        )}
      </div>
    </div>
  );
}
