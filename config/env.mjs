// Stage 2 foundation module: runtime configuration.
export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT) || 3000,
  host: process.env.HOST || '127.0.0.1',
  dataDir: process.env.WICKLINE_DATA_DIR || '',
  proxyUrl: process.env.WICKLINE_PROXY || process.env.HTTPS_PROXY || process.env.ALL_PROXY || '',
  logLevel: (process.env.LOG_LEVEL || 'info').toLowerCase(),
  features: {
    yahoo: true,
    moomooApiKey: Boolean(process.env.MOOMOO_API_KEY && process.env.MOOMOO_API_SECRET),
    moomooOAuth: true,
    ai: Boolean(process.env.GEMINI_API_KEY || process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY),
    history: true,
    communityScripts: false
  }
};

export function isProduction() {
  return env.nodeEnv === 'production';
}
