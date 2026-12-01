/**
 * AuraLog API Proxy + Persistence
 *
 * API key flow:
 *   The Anthropic API key is NOT passed via environment variable.
 *   Users enter their key in-app after install. The key is persisted
 *   to /data/apikey.txt on the Umbrel host filesystem.
 *
 * Routes:
 *   GET  /api/entries           — read all journal entries from disk
 *   POST /api/entries           — save all journal entries to disk
 *   POST /api/claude            — proxy to Anthropic /v1/messages
 *   GET  /api/health            — liveness check
 *   GET  /api/status            — AI key configured? (boolean, never exposes key)
 *   GET  /api/settings/apikey   — is a key set? (boolean only)
 *   PUT  /api/settings/apikey   — set or update the Anthropic API key
 *   DELETE /api/settings/apikey — remove the stored key
 */

import express from 'express';
import { createServer } from 'http';
import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync } from 'fs';
import rateLimit from 'express-rate-limit';
import helmet from 'helmet';
import { isAllowedOrigin, STRICT_ORIGIN } from './origin.js';

const app = express();
const PORT = process.env.PORT || 3851;
const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_MODEL = process.env.AURALOG_MODEL || 'claude-sonnet-5-5';

// Where data lives inside the container.
// docker-compose mounts: ${APP_DATA_DIR}/data:/data
const DATA_DIR     = process.env.DATA_DIR || '/data';
const ENTRIES_FILE = `${DATA_DIR}/entries.json`;
const APIKEY_FILE  = `${DATA_DIR}/apikey.txt`;

// Ensure /data exists on first run
if (!existsSync(DATA_DIR)) {
  mkdirSync(DATA_DIR, { recursive: true });
}

// Read API key from disk (returns empty string if not set)
function getApiKey() {
  try {
    if (existsSync(APIKEY_FILE)) {
      return readFileSync(APIKEY_FILE, 'utf8').trim();
    }
  } catch (err) {
    console.error('[proxy] error reading API key file:', err.message);
  }
  // Fall back to env var for backward compat / local dev
  return process.env.ANTHROPIC_API_KEY || '';
}

// ─── Security middleware ──────────────────────────────────────────────────────

app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));

app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  if (isAllowedOrigin(origin, req.headers.host)) return next();
  console.warn(`[security] blocked origin: "${origin}" (host: "${req.headers.host || ''}", strict: ${STRICT_ORIGIN})`);
  return res.status(403).json({ error: 'Forbidden: request origin does not match this AuraLog host' });
});
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Slow down.' },
});
app.use('/api/claude', limiter);

// The journal is saved as one JSON array, so it outgrows 64 KB after roughly a
// hundred entries. Give that route a larger limit; everything else stays small.
// (body-parser skips a body that is already parsed, so the second parser is a no-op there.)
app.use('/api/entries', express.json({ limit: '10mb' }));
app.use(express.json({ limit: '64kb' }));

// ─── Journal persistence ──────────────────────────────────────────────────────

app.get('/api/entries', (req, res) => {
  try {
    if (!existsSync(ENTRIES_FILE)) {
      return res.json([]);
    }
    const data = readFileSync(ENTRIES_FILE, 'utf8');
    res.json(JSON.parse(data));
  } catch (err) {
    console.error('[proxy] read entries error:', err.message);
    res.status(500).json({ error: 'Failed to read entries' });
  }
});

app.post('/api/entries', (req, res) => {
  try {
    const entries = req.body;
    if (!Array.isArray(entries)) {
      return res.status(400).json({ error: 'Body must be an array' });
    }
    const tmp = `${ENTRIES_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    renameSync(tmp, ENTRIES_FILE);
    res.json({ ok: true, count: entries.length });
  } catch (err) {
    console.error('[proxy] write entries error:', err.message);
    res.status(500).json({ error: 'Failed to save entries' });
  }
});

// ─── API key management ───────────────────────────────────────────────────────

app.get('/api/settings/apikey', (req, res) => {
  const key = getApiKey();
  res.json({
    configured: Boolean(key),
    hint: key ? `...${key.slice(-4)}` : null,
  });
});

app.put('/api/settings/apikey', (req, res) => {
  const { key } = req.body;
  if (!key || typeof key !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid key' });
  }
  const trimmed = key.trim();
  if (!trimmed.startsWith('sk-ant-')) {
    return res.status(400).json({ error: 'Key should start with sk-ant-' });
  }
  try {
    writeFileSync(APIKEY_FILE, trimmed, { encoding: 'utf8', mode: 0o600 });
    console.log('[proxy] API key updated');
    res.json({ ok: true, configured: true, hint: `...${trimmed.slice(-4)}` });
  } catch (err) {
    console.error('[proxy] write API key error:', err.message);
    res.status(500).json({ error: 'Failed to save API key' });
  }
});

app.delete('/api/settings/apikey', (req, res) => {
  try {
    if (existsSync(APIKEY_FILE)) {
      unlinkSync(APIKEY_FILE);
    }
    console.log('[proxy] API key removed');
    res.json({ ok: true, configured: false });
  } catch (err) {
    console.error('[proxy] delete API key error:', err.message);
    res.status(500).json({ error: 'Failed to remove API key' });
  }
});

// ─── Health / status ──────────────────────────────────────────────────────────

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/status', (req, res) => {
  res.json({ aiEnabled: Boolean(getApiKey()) });
});

// ─── Claude proxy ─────────────────────────────────────────────────────────────

app.post('/api/claude', async (req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    return res.status(503).json({
      error: 'AI features not configured. Add your Anthropic API key in Settings.',
      code: 'NO_API_KEY',
    });
  }

  // The web app sends { system, messages: [{ role: 'user', content }], max_tokens }.
  const { system, messages, max_tokens } = req.body;
  const prompt = Array.isArray(messages) && messages.length === 1 ? messages[0].content : null;
  if (!prompt || typeof prompt !== 'string') {
    return res.status(400).json({ error: 'Missing or invalid prompt' });
  }
  if (prompt.length > 8000) {
    return res.status(400).json({ error: 'Prompt too long (max 8000 chars)' });
  }

  try {
    const upstream = await fetch(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: Math.min(Number(max_tokens) || 1024, 4096),
        // Journal prompts are short and max_tokens is small: turn thinking off so
        // thinking tokens can't use up the budget and leave an empty reply.
        // Sonnet 5.5 rejects type "disabled"; "between_tools" is its off switch (valid at
        // effort high or below) and only Sonnet 5.5 accepts it, so leave other models
        // set through AURALOG_MODEL on their default.
        ...(CLAUDE_MODEL === 'claude-sonnet-5-5' ? { thinking: { type: 'between_tools' } } : {}),
        output_config: { effort: 'low' },
        system: typeof system === 'string' && system ? system : 'You are a thoughtful journaling assistant. Be empathetic, insightful, and concise.',
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    const data = await upstream.json();

    if (!upstream.ok) {
      const status = upstream.status === 401 ? 401
                   : upstream.status === 429 ? 429
                   : 502;
      return res.status(status).json({
        error: data?.error?.message || 'Upstream API error',
        code: data?.error?.type || 'UPSTREAM_ERROR',
      });
    }

    // Newer models can return thinking blocks before the text; the web app reads content[0].text.
    res.json({ content: (data.content || []).filter(b => b.type === 'text') });

  } catch (err) {
    console.error('[proxy] fetch error:', err.message);
    res.status(502).json({ error: 'Could not reach Anthropic API', code: 'NETWORK_ERROR' });
  }
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Start ────────────────────────────────────────────────────────────────────

createServer(app).listen(PORT, '0.0.0.0', () => {
  const keyConfigured = Boolean(getApiKey());
  console.log(`[auralog-proxy] listening on port ${PORT}`);
  console.log(`[auralog-proxy] AI features: ${keyConfigured ? 'ENABLED' : 'DISABLED (add key in Settings)'}`);
  console.log(`[auralog-proxy] journal storage: ${ENTRIES_FILE}`);
});
