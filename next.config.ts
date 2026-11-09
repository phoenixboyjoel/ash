import type { NextConfig } from 'next';
const config: NextConfig = {
  ...(process.env.ASH_BUILD_DESKTOP === '1' ? { output: 'standalone' as const, distDir: '.next-desktop' } : {}),
  poweredByHeader: false,
  serverExternalPackages: ['@libsql/client'],
  async headers() {
    return [{ source:'/:path*', headers:[
      { key:'X-Content-Type-Options', value:'nosniff' },
      { key:'X-Frame-Options', value:'DENY' },
      { key:'Referrer-Policy', value:'no-referrer' },
      // Recording is available only in the desktop build. Electron separately
      // requires a visible owner-initiated session and a native confirmation.
      { key:'Permissions-Policy', value:process.env.ASH_BUILD_DESKTOP === '1'
        ? 'camera=(), microphone=(self), display-capture=(self), geolocation=()'
        : 'camera=(), microphone=(), display-capture=(), geolocation=()' },
    ] }];
  },
};
export default config;
