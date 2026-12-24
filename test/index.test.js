const test = require('node:test');
const assert = require('node:assert/strict');

const { ALEXA_SKILL_ID, skill } = require('../server/index');

function launchEnvelope(locale) {
  const skillId = ALEXA_SKILL_ID || 'amzn1.ask.skill.test';
  return {
    version: '1.0',
    session: {
      new: true,
      sessionId: `session-${locale}`,
      application: { applicationId: skillId },
      user: { userId: 'amzn1.ask.account.test' },
    },
    context: {
      System: {
        application: { applicationId: skillId },
        user: { userId: 'amzn1.ask.account.test' },
      },
    },
    request: {
      type: 'LaunchRequest',
      requestId: `request-${locale}`,
      timestamp: '2026-08-28T12:00:00.000Z',
      locale,
    },
  };
}

test('localizes launch responses for supported locales', async () => {
  const english = await skill.invoke(launchEnvelope('en-US'));
  const spanish = await skill.invoke(launchEnvelope('es-MX'));

  assert.match(english.response.outputSpeech.ssml, /Codex is ready/);
  assert.match(spanish.response.outputSpeech.ssml, /Codex está listo/);
});
