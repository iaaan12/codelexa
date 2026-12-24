'use strict';

function normalizeVoiceCommand(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function unwrapNaturalCodexRequest(value) {
  const text = String(value || '').trim();
  if (!text) return text;
  const wrappers = [
    /^(?:preg[uú]ntale|preguntale)(?:\s+a\s+codex)?\s*[:,.-]?\s+/i,
    /^(?:pregunta)(?:\s+a\s+codex)?\s*[:,.-]?\s+/i,
    /^(?:decile|dile)(?:\s+a\s+codex)?\s*[:,.-]?\s+/i,
    /^quiero\s+que\s+(?:le\s+)?(?:preguntes|digas)(?:\s+a\s+codex)?\s*[:,.-]?\s+/i,
  ];
  for (const pattern of wrappers) {
    const unwrapped = text.replace(pattern, '').trim();
    if (unwrapped && unwrapped !== text) return unwrapped;
  }
  return text;
}

module.exports = { normalizeVoiceCommand, unwrapNaturalCodexRequest };
