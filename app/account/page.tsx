import dynamic from 'next/dynamic';
import LoadingSpinner from '@/components/loading-spinner';
import dkMessages from '../../messages/dk.json';
import enMessages from '../../messages/en.json';

// Translation function (not a React hook)
function getTranslations() {
  const language = typeof window !== 'undefined' ? (localStorage.getItem('language') || 'dk') : 'dk';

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

const AccountClient = dynamic(() => import("@/components/account-client"), {
  ssr: false,
  loading: () => {
    const t = getTranslations();
    return (
      <div className="min-h-screen pt-20 pb-8">
        <div className="mx-auto max-w-4xl px-4 sm:px-6 lg:px-8">
          <div className="flex flex-col items-center justify-center py-20">
            <LoadingSpinner size={120} label={t('account.loading')} />
          </div>
        </div>
      </div>
    );
  }
});

export default function AccountPage() {
  return <AccountClient />;
}
