import createNextIntlPlugin from 'next-intl/plugin';
import type { NextConfig } from 'next';

import {
  BYTES_PER_MIB,
  MAX_REQUEST_BODY_BYTES,
} from './lib/server/shared/body-limits';

const desktopDevelopment = process.env.CODEBUDDY_DESKTOP_DEV?.trim() === '1';

const nextConfig: NextConfig = {
  ...(desktopDevelopment ? { distDir: '.next-desktop' } : {}),
  output: 'standalone',
  experimental: {
    // Next drops the entire chunk that crosses its buffer cap. Leave room for
    // that chunk so the route's byte counter can report 413 for chunked bodies.
    proxyClientMaxBodySize: MAX_REQUEST_BODY_BYTES + BYTES_PER_MIB,
  },
  outputFileTracingIncludes: {
    '/*': ['./lib/server/storage/migrations/**'],
  },
  typedRoutes: true,
  headers: async () => [
    {
      source: '/sw.js',
      headers: [
        {
          key: 'Content-Type',
          value: 'application/javascript; charset=utf-8',
        },
        // A cached worker would keep serving the previous console shell after
        // a redeploy, so the browser has to revalidate it on every load.
        {
          key: 'Cache-Control',
          value: 'no-cache, no-store, must-revalidate',
        },
        {
          key: 'Content-Security-Policy',
          value: "default-src 'self'; script-src 'self'",
        },
      ],
    },
  ],
};

const withNextIntl = createNextIntlPlugin('./lib/i18n/request.ts');

export default withNextIntl(nextConfig);
