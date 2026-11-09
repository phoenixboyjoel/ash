import type { Metadata, Viewport } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: 'Daybook · Your personal organizer',
  description: 'A private place for your commitments, people, projects, and everything on your mind.',
  manifest: '/manifest.webmanifest',
  appleWebApp: { capable: true, title: 'Daybook', statusBarStyle: 'default' },
  icons: { icon: '/icon.svg', apple: '/icon-180.png' },
};
export const viewport: Viewport = { width: 'device-width', initialScale: 1, themeColor: '#171d28' };
export default function Layout({children}: Readonly<{children: React.ReactNode}>) {
  return <html lang="en"><body>{children}</body></html>;
}
