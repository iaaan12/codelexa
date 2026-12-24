'use strict';

const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GROQ_TIMEOUT_MS = 900;
const DEFAULT_GEMINI_TIMEOUT_MS = 1500;
const DEFAULT_MAX_OUTPUT_CHARS = 700;

const SYSTEM_PROMPT = [
  'Sos el cerebro rapido de Codelexa, un asistente de voz.',
  'Responde de forma natural, breve y sin markdown. En espanol usa un tono argentino claro.',
  'No inventes acciones ni datos actuales.',
  'Si el pedido necesita usar la PC, Chrome/navegador, pantalla, escritorio, archivos locales, terminal, codigo local, aplicaciones, Computer Use, o ejecutar/modificar algo, responde exactamente DELEGAR_CODEX.',
  'Si necesita datos actuales o en tiempo real de la web que no puedas conocer de forma confiable sin navegar, responde exactamente DELEGAR_CODEX.',
  'Si necesita recordar, continuar o consultar contexto previo que solo esta en Codex, responde exactamente DELEGAR_CODEX.',
  'Si el usuario pregunta si una tarea pendiente termino, dice ya esta/listo/termino, o pregunta que dijo/respondio Codex, responde exactamente CONSULTAR_PENDIENTE.',
  'Nunca afirmes que abriste, cerraste, modificaste, buscaste en vivo o ejecutaste algo si no lo hiciste.',
  'Para respuestas normales usa como maximo dos frases cortas, salvo que sea imposible responder correctamente asi.',
].join(' ');

class FastCloudChatService {
  constructor({
    fetchImpl = globalThis.fetch,
    groqApiKey = process.env.CODELEXA_GROQ_API_KEY || '',
    geminiApiKey = process.env.CODELEXA_GEMINI_API_KEY || '',
    groqModel = process.env.CODELEXA_GROQ_MODEL || DEFAULT_GROQ_MODEL,
    geminiModel = process.env.CODELEXA_GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    groqTimeoutMs = parsePositiveInteger(process.env.CODELEXA_GROQ_TIMEOUT_MS, DEFAULT_GROQ_TIMEOUT_MS),
    geminiTimeoutMs = parsePositiveInteger(process.env.CODELEXA_GEMINI_TIMEOUT_MS, DEFAULT_GEMINI_TIMEOUT_MS),
    maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.fetchImpl = fetchImpl;
    this.groqApiKey = String(groqApiKey || '').trim();
    this.geminiApiKey = String(geminiApiKey || '').trim();
    this.groqModel = String(groqModel || DEFAULT_GROQ_MODEL).trim();
    this.geminiModel = String(geminiModel || DEFAULT_GEMINI_MODEL).trim();
    this.groqTimeoutMs = groqTimeoutMs;
    this.geminiTimeoutMs = geminiTimeoutMs;
    this.maxOutputChars = maxOutputChars;
  }

  isConfigured() {
    return Boolean(this.groqApiKey || this.geminiApiKey);
  }

  async answer({ message, locale = 'es-US', history = [] } = {}) {
    const normalizedMessage = String(message || '').trim();
    if (!normalizedMessage || !this.isConfigured()) {
      return { route: 'codex', reason: this.isConfigured() ? 'empty_message' : 'no_fast_provider' };
    }

    const providers = [];
    if (this.groqApiKey) {
      providers.push({
        name: 'groq',
        call: () => this._callGroq({ message: normalizedMessage, locale, history }),
      });
    }
    if (this.geminiApiKey) {
      providers.push({
        name: 'gemini',
        call: () => this._callGemini({ message: normalizedMessage, locale, history }),
      });
    }

    for (const provider of providers) {
      try {
        const text = sanitizeProviderText(await provider.call(), this.maxOutputChars);
        const control = parseControlToken(text);
        if (control === 'DELEGAR_CODEX') {
          return { route: 'codex', provider: provider.name, reason: 'provider_delegated' };
        }
        if (control === 'CONSULTAR_PENDIENTE') {
          return { route: 'pending', provider: provider.name };
        }
        if (text) {
          return { route: 'fast', provider: provider.name, response: text };
        }
      } catch {
        // Provider errors are intentionally silent here. The caller may log only the provider name.
      }
    }

    return { route: 'unavailable', reason: 'fast_providers_unavailable' };
  }

  async _callGroq({ message, history }) {
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      ...normalizeHistory(history).map(item => ({ role: item.role, content: item.text })),
      { role: 'user', content: message },
    ];

    const response = await fetchWithTimeout(this.fetchImpl, 'https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + this.groqApiKey,
      },
      body: JSON.stringify({
        model: this.groqModel,
        messages,
        max_completion_tokens: 160,
        reasoning_effort: 'low',
        reasoning_format: 'hidden',
      }),
    }, this.groqTimeoutMs);

    if (!response.ok) throw providerError('groq', response.status);
    const body = await response.json();
    return body?.choices?.[0]?.message?.content || '';
  }

  async _callGemini({ message, history }) {
    const contents = [
      ...normalizeHistory(history).map(item => ({
        role: item.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: item.text }],
      })),
      { role: 'user', parts: [{ text: message }] },
    ];

    const response = await fetchWithTimeout(
      this.fetchImpl,
      'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(this.geminiModel) + ':generateContent',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.geminiApiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents,
          generationConfig: {
            maxOutputTokens: 160,
            thinkingConfig: { thinkingLevel: 'minimal' },
          },
        }),
      },
      this.geminiTimeoutMs
    );

    if (!response.ok) throw providerError('gemini', response.status);
    const body = await response.json();
    const parts = body?.candidates?.[0]?.content?.parts || [];
    return parts.map(part => typeof part?.text === 'string' ? part.text : '').join('');
  }
}

function normalizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === 'user' || item.role === 'assistant'))
    .map(item => ({
      role: item.role,
      text: String(item.text || '').trim().slice(0, 600),
    }))
    .filter(item => item.text)
    .slice(-6);
}

function parseControlToken(text) {
  const normalized = String(text || '')
    .trim()
    .replace(/^\x60{1,3}|\x60{1,3}$/g, '')
    .replace(/^["']+|["']+$/g, '')
    .replace(/[.!]+$/g, '')
    .trim()
    .toUpperCase();
  if (normalized === 'DELEGAR_CODEX') return 'DELEGAR_CODEX';
  if (normalized === 'CONSULTAR_PENDIENTE') return 'CONSULTAR_PENDIENTE';
  return '';
}

function sanitizeProviderText(text, maxChars = DEFAULT_MAX_OUTPUT_CHARS) {
  return String(text || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxChars);
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function parsePositiveInteger(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function providerError(provider, status) {
  const error = new Error(provider + ' request failed with HTTP ' + String(status || 'unknown'));
  error.code = 'FAST_PROVIDER_HTTP';
  return error;
}

function createFastCloudChatService(options) {
  return new FastCloudChatService(options);
}

module.exports = {
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  DEFAULT_GROQ_MODEL,
  DEFAULT_GROQ_TIMEOUT_MS,
  FastCloudChatService,
  SYSTEM_PROMPT,
  createFastCloudChatService,
  parseControlToken,
  sanitizeProviderText,
};
