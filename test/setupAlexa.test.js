const test = require('node:test');
const assert = require('node:assert/strict');

const {
  discoverAlexaUserId,
  extractAlexaUserId,
} = require('../scripts/setup-alexa');

test('extracts the Alexa user id from a simulator invocation request', () => {
  const value = extractAlexaUserId({
    body: {
      result: {
        skillExecutionInfo: {
          invocations: [{
            invocationRequest: {
              body: {
                context: { System: { user: { userId: 'amzn1.ask.account.TEST' } } },
              },
            },
          }],
        },
      },
    },
  });
  assert.equal(value, 'amzn1.ask.account.TEST');
});

test('discovers the Alexa user id through a completed ASK simulation', async () => {
  const outputs = [
    JSON.stringify({ body: { id: 'sim-1' } }),
    JSON.stringify({ body: { status: 'IN_PROGRESS' } }),
    JSON.stringify({
      body: {
        status: 'SUCCESSFUL',
        result: {
          skillExecutionInfo: {
            invocations: [{
              invocationRequest: {
                body: {
                  context: { System: { user: { userId: 'amzn1.ask.account.REAL' } } },
                },
              },
            }],
          },
        },
      },
    }),
  ];
  const calls = [];
  const result = await discoverAlexaUserId({
    skillId: 'amzn1.ask.skill.test',
    attempts: 3,
    pollMs: 1,
    async runAsk(args) {
      calls.push(args);
      return outputs.shift();
    },
  });
  assert.equal(result.userId, 'amzn1.ask.account.REAL');
  assert.equal(result.simulationId, 'sim-1');
  assert.equal(calls.length, 3);
});

test('fails clearly when the simulator completes without an Alexa user id', async () => {
  const outputs = [
    JSON.stringify({ body: { id: 'sim-2' } }),
    JSON.stringify({ body: { status: 'FAILED', result: { error: { message: 'Skill is not enabled' } } } }),
  ];
  await assert.rejects(
    discoverAlexaUserId({
      skillId: 'amzn1.ask.skill.test',
      attempts: 1,
      pollMs: 1,
      async runAsk() { return outputs.shift(); },
    }),
    /Skill is not enabled/
  );
});
