// Runtime Zod schemas for REST endpoints, embed bridge messages, and OpenAPI generation.
import { z } from 'zod';

export const ProviderIdSchema = z.enum([
  'yahoo',
  'moomoo',
  'moomoo-oauth',
  'binance',
  'binancef',
  'coinbase',
  'alpaca',
  'twelvedata',
  'oanda',
]);

export const SessionSchema = z.enum(['pre', 'rth', 'post', 'overnight', 'closed', '24x7']);

export const OHLCVBarSchema = z.object({
  time: z.number().finite(),
  utcTime: z.number().finite().optional(),
  open: z.number().finite(),
  high: z.number().finite(),
  low: z.number().finite(),
  close: z.number().finite(),
  volume: z.number().finite().nonnegative(),
});

export const QuoteSchema = z.object({
  symbol: z.string().min(1).max(64),
  provider: ProviderIdSchema.optional(),
  price: z.number().finite(),
  prevClose: z.number().finite().nullable().optional(),
  change: z.number().finite().nullable().optional(),
  changePct: z.number().finite().nullable().optional(),
  volume: z.number().finite().nonnegative().nullable().optional(),
  extPrice: z.number().finite().nullable().optional(),
  extChange: z.number().finite().nullable().optional(),
  extChangePct: z.number().finite().nullable().optional(),
  extVolume: z.number().finite().nonnegative().nullable().optional(),
  session: SessionSchema.optional(),
  marketState: z.string().optional(),
  precision: z.number().int().min(0).max(12).optional(),
  timestampMs: z.number().finite().optional(),
});

export const RegisteredModuleSummarySchema = z.object({
  name: z.string().min(1),
  routes: z.array(z.string()),
  markers: z.boolean(),
});

export const HealthResponseSchema = z.object({
  app: z.literal('wickline'),
  version: z.string().nullable(),
  apiVersion: z.literal('v1'),
  features: z.array(z.string()),
  modules: z.array(RegisteredModuleSummarySchema),
});

export const ChartQuerySchema = z.object({
  symbol: z.string().trim().min(1).max(64),
  tf: z.string().trim().min(1).max(16).default('1D'),
  live: z.enum(['0', '1', 'true', 'false']).optional(),
  prepost: z.enum(['0', '1', 'true', 'false']).optional(),
});

export const QuotesQuerySchema = z.object({
  symbols: z.string().trim().min(1).max(2048),
  asOf: z.coerce.number().finite().nonnegative().optional(),
});

export const OptionsQuerySchema = z.object({
  symbol: z.string().trim().min(1).max(64),
  expiry: z.coerce.number().int().positive().optional(),
});

export const EmbedMarkerSchema = z.object({
  id: z.string().max(64).optional(),
  time: z.number().finite().positive(),
  position: z.enum(['aboveBar', 'belowBar', 'inBar']).default('aboveBar'),
  shape: z.enum(['arrowUp', 'arrowDown', 'circle', 'square']).default('circle'),
  color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/, 'Hex color required').default('#2962ff'),
  text: z.string().max(80).optional(),
  size: z.number().min(0).max(4).optional(),
});

export const EmbedCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('wickline:setSymbol'), symbol: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal('wickline:setTimeframe'), tf: z.string().trim().min(1).max(12) }),
  z.object({ type: z.literal('wickline:setStyle'), style: z.enum(['classic', 'modern']) }),
  z.object({ type: z.literal('wickline:setMode'), mode: z.enum(['dark', 'light']) }),
  z.object({ type: z.literal('wickline:setReplayTime'), time: z.number().finite().nonnegative().nullable() }),
  z.object({ type: z.literal('wickline:addMarkers'), source: z.string().max(48).optional(), markers: z.array(EmbedMarkerSchema).max(500) }),
  z.object({ type: z.literal('wickline:clearMarkers'), source: z.string().max(48).optional() }),
]);

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    schemas: Record<string, unknown>;
  };
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
}

/** Generates an OpenAPI 3.1 document from the canonical Zod contract schemas. */
export function generateOpenApiSpec(version = '0.1.24'): OpenApiDocument {
  const healthRef = { $ref: '#/components/schemas/HealthResponse' };
  const barRef = { $ref: '#/components/schemas/OHLCVBar' };
  const quoteRef = { $ref: '#/components/schemas/Quote' };

  return {
    openapi: '3.1.0',
    info: {
      title: 'Wickline Terminal API',
      version,
      description: 'Versioned (/api/v1/*) and legacy (/api/*) HTTP API for Wickline Terminal. Timestamps in OHLCV bars use Unix seconds; quote timestamps use Unix milliseconds.',
    },
    servers: [
      { url: '/api/v1', description: 'Versioned v1 API (preferred)' },
      { url: '/api', description: 'Unversioned API (permanently retained for backward compatibility)' },
    ],
    paths: {
      '/health': {
        get: {
          summary: 'Health check, capabilities, and registered modules',
          responses: {
            '200': { description: 'Healthy', content: { 'application/json': { schema: healthRef } } },
          },
        },
      },
      '/test/connection': {
        get: {
          summary: 'Moomoo OAuth WebSocket gateway & Yahoo fallback connectivity test',
          responses: { '200': { description: 'Connection diagnostic report' } },
        },
      },
      '/session': {
        get: { summary: 'Inspect active authenticated session status and CSRF token', responses: { '200': { description: 'Session metadata' } } },
        post: { summary: 'Mint signed HttpOnly session cookie (same-origin local or Bearer exchange)', responses: { '200': { description: 'Session created' }, '401': { description: 'Unauthorized' }, '403': { description: 'Forbidden origin' } } },
        delete: { summary: 'Clear session cookie', responses: { '200': { description: 'Session cleared' } } },
      },
      '/debug/routes': {
        get: {
          summary: 'Registered route inventory (gated by ENABLE_DEBUG_ROUTES=1 and auth)',
          responses: { '200': { description: 'Route table' }, '401': { description: 'Unauthorized' }, '404': { description: 'Disabled' } },
        },
      },
      '/moomoo/oauth/callback': { get: { summary: 'Legacy Moomoo OAuth redirect callback', responses: { '200': { description: 'OAuth callback handled' } } } },
      '/moomoo-oauth/callback': { get: { summary: 'Moomoo OAuth redirect callback', responses: { '200': { description: 'OAuth callback handled' } } } },
      '/moomoo-oauth/login': { get: { summary: 'Start Moomoo OAuth login flow', responses: { '302': { description: 'Redirect to Moomoo OAuth' } } } },
      '/moomoo-oauth/status': { get: { summary: 'Moomoo OAuth session status', responses: { '200': { description: 'OAuth status' } } } },
      '/moomoo-oauth/test': { get: { summary: 'Moomoo OAuth quote connectivity probe', responses: { '200': { description: 'Diagnostic result' } } } },
      '/moomoo-oauth/search': { get: { summary: 'Moomoo symbol search', responses: { '200': { description: 'Matching instruments' } } } },
      '/moomoo-oauth/chart': { get: { summary: 'Moomoo forward-adjusted OHLCV chart bars', responses: { '200': { description: 'Normalized Moomoo chart payload' } } } },
      '/moomoo-oauth/older': { get: { summary: 'Moomoo older OHLCV history page', responses: { '200': { description: 'Older bars' } } } },
      '/moomoo-oauth/stream': { get: { summary: 'Moomoo OAuth Server-Sent Events quote stream', responses: { '200': { description: 'text/event-stream' } } } },
      '/moomoo-oauth/logout': { post: { summary: 'Clear Moomoo OAuth session and disconnect stream', responses: { '200': { description: 'Logged out' } } } },
      '/ai/providers': { get: { summary: 'Configured Literoute AI gateway aliases (never returns secret keys)', responses: { '200': { description: 'Provider metadata' } } } },
      '/ai/chat': { post: { summary: 'Authenticated AI chart assistant completion via Literoute gateway (JSON or SSE stream)', responses: { '200': { description: 'Assistant reply or SSE stream' }, '403': { description: 'Cross-origin denied' }, '503': { description: 'AI gateway unavailable' } } } },
      '/ai/key': {
        put: { summary: 'Retired direct provider key editor (returns 410 Gone migration notice)', responses: { '410': { description: 'Migrated to server-side Literoute configuration' } } },
        delete: { summary: 'Retired direct provider key deletion (returns 410 Gone migration notice)', responses: { '410': { description: 'Migrated to server-side Literoute configuration' } } },
      },
      '/history/status': { get: { summary: 'Downloaded local history status and active jobs', responses: { '200': { description: 'History status' } } } },
      '/history/bars': { get: { summary: 'Downloaded crypto history bars', responses: { '200': { description: 'Compact bar tuples' } } } },
      '/history/older': { get: { summary: 'Downloaded Yahoo/Alpaca older intraday bars with fallback provenance', responses: { '200': { description: 'Older bars and source provenance' } } } },
      '/history/settings': { post: { summary: 'Update local history settings (auto-backfill, Alpaca credentials)', responses: { '200': { description: 'Updated history status' } } } },
      '/history/prefetch': { post: { summary: 'Trigger background history prefetch for active chart', responses: { '200': { description: 'Prefetch scheduled' } } } },
      '/history/download': { post: { summary: 'Start explicit history download job', responses: { '200': { description: 'Job ID' } } } },
      '/history/cancel': { post: { summary: 'Cancel an active history download job', responses: { '200': { description: 'Cancellation result' } } } },
      '/history/delete': { post: { summary: 'Delete downloaded local history for one symbol or all symbols', responses: { '200': { description: 'Updated history status' } } } },
      '/smart-money/wallets': { get: { summary: 'Temporary read-only StratLab Smart Money wallets proxy (retirable via SMART_MONEY_PROXY_ENABLED=0)', responses: { '200': { description: 'Wallets envelope' }, '410': { description: 'Retired when proxy disabled' } } } },
      '/smart-money/signals': { get: { summary: 'Temporary read-only StratLab Smart Money signals proxy (retirable via SMART_MONEY_PROXY_ENABLED=0)', responses: { '200': { description: 'Signals envelope' }, '410': { description: 'Retired when proxy disabled' } } } },
      '/smart-money/flow': { get: { summary: 'Temporary read-only StratLab Smart Money derivatives & flow proxy (retirable via SMART_MONEY_PROXY_ENABLED=0)', responses: { '200': { description: 'Flow envelope' }, '410': { description: 'Retired when proxy disabled' } } } },
      '/smart-money/rankings': { get: { summary: 'Temporary read-only StratLab Smart Money rankings proxy (retirable via SMART_MONEY_PROXY_ENABLED=0)', responses: { '200': { description: 'Rankings envelope' }, '410': { description: 'Retired when proxy disabled' } } } },
      '/modules/smart-money/health': { get: { summary: 'Portable Smart Money module health, collector lease, and feed freshness', responses: { '200': { description: 'Module health' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/signals': { get: { summary: 'Portable Smart Money tenant-scoped signals list', responses: { '200': { description: 'Signals envelope' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/wallets': { get: { summary: 'Portable Smart Money tenant-scoped wallets list', responses: { '200': { description: 'Wallets envelope' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/ranking': { get: { summary: 'Portable Smart Money live signal ranking', responses: { '200': { description: 'Ranking envelope' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/stream': { get: { summary: 'Portable Smart Money SSE signal stream', responses: { '200': { description: 'text/event-stream' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/snapshots': { get: { summary: 'Portable Smart Money research snapshot export catalog', responses: { '200': { description: 'Snapshot catalog' }, '401': { description: 'Unauthorized' } } } },
      '/modules/smart-money/snapshots/export': { get: { summary: 'Authenticated lookahead-safe Smart Money snapshot export with SHA-256 digest and coverage metadata', responses: { '200': { description: 'Snapshot export payload' }, '401': { description: 'Unauthorized' }, '403': { description: 'Missing export scope' } } } },
      '/logo/{path}': { get: { summary: 'Cached company/asset logo proxy', responses: { '200': { description: 'Image bytes' }, '404': { description: 'Not found' } } } },
      '/yahoo/chart': {
        get: {
          summary: 'OHLCV bars for a symbol and timeframe (Unix seconds) with parity provenance metadata',
          parameters: [
            { name: 'symbol', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'tf', in: 'query', required: false, schema: { type: 'string', default: '1D' } },
            { name: 'live', in: 'query', required: false, schema: { type: 'string' } },
            { name: 'prepost', in: 'query', required: false, schema: { type: 'string' } },
          ],
          responses: {
            '200': {
              description: 'Normalized chart payload',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      bars: { type: 'array', items: barRef },
                      meta: { type: 'object' },
                    },
                  },
                },
              },
            },
            '400': { description: 'Missing or invalid symbol' },
          },
        },
      },
      '/yahoo/quotes': {
        get: {
          summary: 'Batch quote snapshot (live or replay at Unix second asOf)',
          parameters: [
            { name: 'symbols', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'asOf', in: 'query', required: false, schema: { type: 'number' } },
          ],
          responses: {
            '200': {
              description: 'Quote map keyed by symbol',
              content: { 'application/json': { schema: { type: 'object', additionalProperties: quoteRef } } },
            },
          },
        },
      },
      '/yahoo/stream': {
        get: {
          summary: 'Unified Server-Sent Events live quote stream',
          parameters: [{ name: 'symbols', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'text/event-stream' } },
        },
      },
      '/yahoo/screener': {
        get: {
          summary: 'Yahoo predefined screener list',
          parameters: [{ name: 'id', in: 'query', required: false, schema: { type: 'string' } }],
          responses: { '200': { description: 'Screener results' } },
        },
      },
      '/yahoo/search': {
        get: {
          summary: 'Symbol search',
          parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Matching instruments' } },
        },
      },
      '/universe/us-stocks': { get: { summary: 'US-listed equity universe (gzipped JSON)', responses: { '200': { description: 'Universe payload' } } } },
      '/universe/us-etfs': { get: { summary: 'US-listed ETF universe (gzipped JSON)', responses: { '200': { description: 'Universe payload' } } } },
      '/screener': {
        get: {
          summary: 'Market screener (gzipped JSON)',
          parameters: [
            { name: 'market', in: 'query', required: false, schema: { type: 'string', default: 'us' } },
            { name: 'asOf', in: 'query', required: false, schema: { type: 'number' } },
          ],
          responses: { '200': { description: 'Screener rows' }, '400': { description: 'Unknown market' } },
        },
      },
      '/heatmap': {
        get: {
          summary: 'Market heatmap snapshot (gzipped JSON)',
          parameters: [{ name: 'market', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Heatmap payload' }, '400': { description: 'Unknown market' } },
        },
      },
      '/options': {
        get: {
          summary: 'Option chain (gzipped JSON)',
          parameters: [
            { name: 'symbol', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'expiry', in: 'query', required: false, schema: { type: 'integer' } },
          ],
          responses: { '200': { description: 'Option chain payload' }, '400': { description: 'Invalid symbol or expiry' } },
        },
      },
      '/news': { get: { summary: 'Market and symbol news headlines', responses: { '200': { description: 'News feed' } } } },
      '/calendar': { get: { summary: 'Economic and earnings calendar', responses: { '200': { description: 'Calendar events' } } } },
      '/fearandgreed': { get: { summary: 'Market sentiment index', responses: { '200': { description: 'Sentiment reading' } } } },
      '/cryptocap': { get: { summary: 'Crypto market cap / dominance series', responses: { '200': { description: 'Series bars' } } } },
      '/community/{path}': { get: { summary: 'Community library index and plain-text scripts', responses: { '200': { description: 'Index JSON or plain-text script' }, '404': { description: 'Not found' } } } },
    },
    components: {
      schemas: {
        OHLCVBar: toJsonSchema(OHLCVBarSchema),
        Quote: toJsonSchema(QuoteSchema),
        HealthResponse: toJsonSchema(HealthResponseSchema),
        EmbedMarker: toJsonSchema(EmbedMarkerSchema),
        EmbedCommand: toJsonSchema(EmbedCommandSchema),
      },
    },
  };
}
