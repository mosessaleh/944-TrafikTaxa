import './globals.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import SiteNavbarServer from '@/components/site-navbar-server';
import { RealtimeProvider } from '@/components/RealtimeProvider';
import ErrorMonitoring from '@/components/ErrorMonitoring';

function resolveMetadataBase(): URL {
  const candidate =
    process.env.PUBLIC_BASE_URL ||
    process.env.APP_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    'http://localhost:3000';
  try {
    return new URL(candidate);
  } catch {
    return new URL('http://localhost:3000');
  }
}

export const metadata: Metadata = {
  metadataBase: resolveMetadataBase(),
  title: '944 Trafik',
  description: 'Taxi booking'
};

export default function RootLayout({ children }: { children: ReactNode }){
  return (
    <html lang="en">
      <body className="bg-gray-50 text-gray-900">
        <RealtimeProvider>
          <SiteNavbarServer />
          <main id="main-content" className="min-h-screen pt-8">
            <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
              {children}
            </div>
          </main>
        </RealtimeProvider>
      </body>
    </html>
  );
}
