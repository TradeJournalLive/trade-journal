if (process.env.VERCEL && process.env.VERCEL_ENV !== 'production' && !process.env.VERCEL_GIT_COMMIT_REF) {
  throw new Error('Missing Vercel branch; cannot verify preview isolation');
}

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  ...(process.env.VERCEL_GIT_COMMIT_REF === 'codex/ovh' || process.env.OVH_READ_PREVIEW === '1'
    ? {pageExtensions: ['ovh.tsx','ovh.jsx'], output: 'export', trailingSlash: true}
    : {})
};

module.exports = nextConfig;
