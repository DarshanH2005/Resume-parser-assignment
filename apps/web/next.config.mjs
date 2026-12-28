const apiOrigin = process.env.RESUME_API_ORIGIN ?? 'http://127.0.0.1:4000';
const hostedApi = process.env.VERCEL === '1' && !process.env.RESUME_API_ORIGIN;

export default {
  // Leave multipart headroom under the Hobby function body limit.
  env: { NEXT_PUBLIC_UPLOAD_MIB: hostedApi ? '4' : '10' },
  experimental: {
    // Leave room for multipart overhead and the parser plus OpenAI deadlines.
    proxyClientMaxBodySize: 11 * 1024 * 1024,
    proxyTimeout: 90_000,
  },
  async rewrites() {
    if (hostedApi) return [];
    return [{ source: '/api/:path*', destination: `${apiOrigin}/api/:path*` }];
  },
};
