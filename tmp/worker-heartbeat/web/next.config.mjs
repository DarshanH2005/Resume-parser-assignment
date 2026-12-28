const apiOrigin = process.env.RESUME_API_ORIGIN ?? 'http://127.0.0.1:4000';

export default {
  experimental: {
    // Leave room for multipart overhead and the parser plus OpenAI deadlines.
    proxyClientMaxBodySize: 11 * 1024 * 1024,
    proxyTimeout: 90_000,
  },
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiOrigin}/api/:path*` }];
  },
};
