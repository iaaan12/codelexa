const test = require('node:test');
const assert = require('node:assert/strict');

const {
  InMemoryPendingResponseStore,
  createDailyChatIntentHandler,
  createProgressiveAnswerChunker,
  createFallbackIntentHandler,
  createReadLastResponseIntentHandler,
  removeSpokenAnswerPrefix,
} = require('../server/dailyChatHandler');

function createResponseBuilder() {
  const response = {
    speech: null,
    repromptText: null,
    shouldEndSession: null,
    directives: [],
  };

  return {
    response,
    speak(text) {
      response.speech = text;
      return this;
    },
    reprompt(text) {
      response.repromptText = text;
      return this;
    },
    addElicitSlotDirective(slotToElicit, updatedIntent) {
      response.directives.push({ type: 'Dialog.ElicitSlot', slotToElicit, updatedIntent });
      return this;
    },
    withShouldEndSession(value) {
      response.shouldEndSession = value;
      return this;
    },
    getResponse() {
      return response;
    },
  };
}

function createHandlerInput(message, locale = 'en-US') {
  return {
    requestEnvelope: {
      request: {
        type: 'IntentRequest',
        locale,
        intent: {
          name: 'DailyChatIntent',
          slots: {
            message: { name: 'message', value: message },
          },
        },
      },
      context: {
        System: {
          user: { userId: 'alexa-user-1' },
        },
      },
    },
    responseBuilder: createResponseBuilder(),
  };
}

test('sends a daily chat message using the Alexa user id', async () => {
  const calls = [];
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send(input) {
        calls.push(input);
        return { threadId: 'thread-1', response: 'Hola Ian, seguimos con Codelexa.' };
      },
    },
  });
  const input = createHandlerInput('¿Qué hicimos hoy?');

  assert.equal(handler.canHandle(input), true);
  const response = await handler.handle(input);

  assert.deepEqual(calls.map(({ userId, message }) => ({ userId, message })), [{
    userId: 'alexa-user-1',
    message: '¿Qué hicimos hoy?',
  }]);
  assert.equal(response.speech, 'Hola Ian, seguimos con Codelexa.');
  assert.equal(response.repromptText, 'What would you like to ask Codex next?');
  assert.equal(response.shouldEndSession, false);
});

test('does not treat Alexa fallback as a daily-chat transcript', async () => {
  const calls = [];
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send(input) {
        calls.push(input);
        return { threadId: 'thread-1', response: 'Seguimos.' };
      },
    },
  });
  const input = createHandlerInput('seguí con la explicación');
  input.requestEnvelope.request.intent.name = 'AMAZON.FallbackIntent';
  input.requestEnvelope.request.inputTranscript = 'seguí con la explicación';

  assert.equal(handler.canHandle(input), false);
  assert.equal(calls.length, 0);
});

test('fallback asks for a repeat without inventing an unavailable transcript', async () => {
  const handler = createFallbackIntentHandler();
  const input = createHandlerInput(undefined);
  input.requestEnvelope.request.intent.name = 'AMAZON.FallbackIntent';
  input.requestEnvelope.request.inputTranscript = 'seguí con la explicación';

  assert.equal(handler.canHandle(input), true);
  const response = await handler.handle(input);

  assert.equal(response.speech, 'I did not catch your message. Please say it again.');
  assert.equal(response.shouldEndSession, false);
});

test('asks the user to repeat a daily chat message when the slot is empty', async () => {
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        throw new Error('must not be called');
      },
    },
  });
  const input = createHandlerInput(undefined);

  const response = await handler.handle(input);

  assert.equal(response.speech, 'I did not catch your message. Please say it again.');
  assert.equal(response.repromptText, 'What would you like to discuss with Codex?');
  assert.equal(response.shouldEndSession, false);
});

test('rejects an oversized voice message before calling Codex', async () => {
  let called = false;
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        called = true;
      },
    },
    maxMessageChars: 4,
  });
  const response = await handler.handle(createHandlerInput('12345'));

  assert.equal(called, false);
  assert.match(response.speech, /too long/i);
});

test('returns a pending response when Codex exceeds the Alexa response window', async () => {
  let receivedSignal;
  const handler = createDailyChatIntentHandler({
    responseTimeoutMs: 5,
    chatService: {
      send({ signal }) {
        receivedSignal = signal;
        return new Promise(() => {});
      },
    },
  });
  const input = createHandlerInput('revisá el proyecto');

  const response = await handler.handle(input);

  assert.equal(response.speech, 'That took too long, so I canceled the request. Please try again with a shorter message.');
  assert.equal(response.shouldEndSession, true);
  assert.equal(receivedSignal?.aborted, true);
});

test('does not claim a queued Desktop turn was canceled when Alexa times out', async () => {
  const handler = createDailyChatIntentHandler({
    responseTimeoutMs: 5,
    timeoutMayComplete: true,
    chatService: {
      send() {
        return new Promise(() => {});
      },
    },
  });

  const response = await handler.handle(createHandlerInput('revisá el proyecto'));

  assert.match(response.speech, /Codex Desktop chat/i);
  assert.doesNotMatch(response.speech, /cancel/i);
  assert.equal(response.shouldEndSession, true);
});

test('keeps a slow Desktop turn retrievable instead of losing the response', async () => {
  const store = new InMemoryPendingResponseStore();
  let resolveTurn;
  const handler = createDailyChatIntentHandler({
    responseTimeoutMs: 5,
    timeoutMayComplete: true,
    pendingResponseStore: store,
    chatService: {
      send() {
        return new Promise(resolve => { resolveTurn = resolve; });
      },
    },
  });

  const input = createHandlerInput('revisá el proyecto', 'es-MX');
  const timeoutResponse = await handler.handle(input);
  assert.match(timeoutResponse.speech, /Sigo con eso/i);
  assert.equal(timeoutResponse.shouldEndSession, false);
  assert.equal(store.get('alexa-user-1').status, 'pending');

  resolveTurn({ threadId: 'thread-1', response: 'Respuesta terminada.' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.get('alexa-user-1').status, 'ready');
});

test('reads and clears a completed deferred Codex response', async () => {
  const store = new InMemoryPendingResponseStore();
  store.track('alexa-user-1', Promise.resolve({
    threadId: 'thread-1',
    response: 'Respuesta lista.',
  }));
  await new Promise(resolve => setImmediate(resolve));

  const handler = createReadLastResponseIntentHandler({
    pendingResponseStore: store,
    speechSanitizer: value => value,
  });
  const input = createHandlerInput(undefined, 'es-MX');
  input.requestEnvelope.request.intent.name = 'ReadLastResponseIntent';

  assert.equal(handler.canHandle(input), true);
  const response = await handler.handle(input);
  assert.equal(response.speech, 'Respuesta lista.');
  assert.equal(response.shouldEndSession, false);
  assert.equal(store.get('alexa-user-1'), null);
});

test('reports when a deferred Codex response is still running', async () => {
  const store = new InMemoryPendingResponseStore();
  store.track('alexa-user-1', new Promise(() => {}));
  const handler = createReadLastResponseIntentHandler({ pendingResponseStore: store });
  const input = createHandlerInput(undefined, 'es-MX');
  input.requestEnvelope.request.intent.name = 'ReadLastResponseIntent';

  const response = await handler.handle(input);
  assert.match(response.speech, /Sigo con eso/i);
  assert.equal(response.shouldEndSession, false);
});

test('reports when there is no deferred Codex response', async () => {
  const handler = createReadLastResponseIntentHandler({
    pendingResponseStore: new InMemoryPendingResponseStore(),
  });
  const input = createHandlerInput(undefined, 'es-MX');
  input.requestEnvelope.request.intent.name = 'ReadLastResponseIntent';

  const response = await handler.handle(input);
  assert.match(response.speech, /ninguna respuesta pendiente/i);
});

test('returns a busy response when the Codex worker queue is full', async () => {
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        const error = new Error('busy');
        error.code = 'CODEX_BUSY';
        throw error;
      },
    },
  });
  const response = await handler.handle(createHandlerInput('revisá el proyecto'));

  assert.equal(response.speech, 'Codex is busy right now. Please try again in a moment.');
  assert.equal(response.shouldEndSession, true);
});

test('explains when the local Codex OAuth session needs a new login', async () => {
  const handler = createDailyChatIntentHandler({
    onError() {},
    chatService: {
      async send() {
        throw new Error('Codex exited with code 1: 401 Unauthorized. Please sign in again.');
      },
    },
  });
  const response = await handler.handle(createHandlerInput('hola'));

  assert.equal(response.speech, 'Codex needs you to sign in again on the computer running this service.');
  assert.equal(response.shouldEndSession, true);
});

test('recognizes the Codex CLI not-logged-in error', async () => {
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        throw new Error('Not logged in');
      },
    },
  });
  const response = await handler.handle(createHandlerInput('hola'));

  assert.match(response.speech, /sign in again/i);
});

test('recognizes a Codex login or expired-token error', async () => {
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        throw new Error('Please run codex login because the access token has expired');
      },
    },
  });
  const response = await handler.handle(createHandlerInput('hola'));

  assert.match(response.speech, /sign in again/i);
});

test('speaks Spanish for the Spanish Alexa locale', async () => {
  const handler = createDailyChatIntentHandler({
    chatService: {
      async send() {
        return { threadId: 'thread-es', response: 'respuesta' };
      },
    },
  });
  const input = createHandlerInput(undefined, 'es-MX');

  const response = await handler.handle(input);

  assert.equal(response.speech, 'No entendí tu mensaje. Repetilo, por favor.');
  assert.equal(response.repromptText, '¿Sobre qué querés hablar con Codex?');
});


test('preserves natural command prefixes before sending the message to Codex', async () => {
  const calls = [];
  const handler = createDailyChatIntentHandler({
    intentPrefixes: { RememberIntent: 'recuerda', WhichQuestionIntent: 'cual' },
    chatService: {
      async send(input) {
        calls.push(input);
        return { threadId: 'thread-1', response: 'ok' };
      },
    },
  });

  const remember = createHandlerInput('que mi palabra es naranja', 'es-US');
  remember.requestEnvelope.request.intent.name = 'RememberIntent';
  assert.equal(handler.canHandle(remember), true);
  await handler.handle(remember);

  const recall = createHandlerInput('era mi palabra de prueba', 'es-US');
  recall.requestEnvelope.request.intent.name = 'WhichQuestionIntent';
  assert.equal(handler.canHandle(recall), true);
  await handler.handle(recall);

  assert.deepEqual(calls.map(call => call.message), [
    'recuerda que mi palabra es naranja',
    'cual era mi palabra de prueba',
  ]);
});


test('re-enters free-form slot elicitation after each successful Codex answer', async () => {
  const handler = createDailyChatIntentHandler({
    continuousDialog: true,
    chatService: {
      async send() {
        return { threadId: 'thread-1', response: 'respuesta libre' };
      },
    },
  });
  const response = await handler.handle(createHandlerInput('frase totalmente arbitraria', 'es-US'));
  assert.equal(response.speech, 'respuesta libre');
  assert.equal(response.shouldEndSession, false);
  assert.equal(response.directives.length, 1);
  assert.equal(response.directives[0].type, 'Dialog.ElicitSlot');
  assert.equal(response.directives[0].slotToElicit, 'message');
  assert.equal(response.directives[0].updatedIntent.name, 'DailyChatIntent');
});


test('sends Codex commentary as progressive Alexa speech without prefixes', async () => {
  const directives = [];
  let sentCount = 0;
  const handler = createDailyChatIntentHandler({
    responseTimeoutMs: 5000,
    progressiveResponseLimit: 5,
    progressiveResponseMaxChars: 500,
    speechSanitizer: value => String(value),
    progressiveSpeechSanitizer: value => String(value),
    onProgressiveSent: () => { sentCount += 1; },
    chatService: {
      async send({ onCommentary }) {
        await onCommentary('Estoy revisando la primera parte.');
        await onCommentary('Estoy revisando la primera parte.');
        for (let i = 2; i <= 7; i += 1) {
          await onCommentary(`Progreso ${i}`);
        }
        return { threadId: 'thread-1', response: 'Respuesta final.' };
      },
    },
  });
  const input = createHandlerInput('analiza esto', 'es-US');
  input.requestEnvelope.request.requestId = 'request-progress-1';
  input.serviceClientFactory = {
    getDirectiveServiceClient() {
      return {
        async enqueue(directive) { directives.push(directive); },
      };
    },
  };

  const response = await handler.handle(input);
  assert.equal(response.speech, 'Respuesta final.');
  assert.equal(directives.length, 5);
  assert.deepEqual(directives[0], {
    header: { requestId: 'request-progress-1' },
    directive: {
      type: 'VoicePlayer.Speak',
      speech: '<speak>Estoy revisando la primera parte.</speak>',
    },
  });
  assert.equal(directives.some(item => /Codex dice/i.test(item.directive.speech)), false);
  assert.equal(sentCount, 5);
});

test('progressive commentary sanitizes speech and directive failures stay best-effort', async () => {
  const directives = [];
  const progressiveErrors = [];
  let enqueueCalls = 0;
  const handler = createDailyChatIntentHandler({
    responseTimeoutMs: 5000,
    speechSanitizer: value => String(value),
    progressiveSpeechSanitizer: value => String(value)
      .replace(/SECRET/g, '[redacted]')
      .replace(/&/g, '&amp;'),
    onProgressiveError: error => progressiveErrors.push(error.message),
    chatService: {
      async send({ onCommentary }) {
        await onCommentary('SECRET & detalle');
        await onCommentary('segundo comentario');
        return { threadId: 'thread-1', response: 'Respuesta final.' };
      },
    },
  });
  const input = createHandlerInput('analiza esto', 'es-US');
  input.requestEnvelope.request.requestId = 'request-progress-errors';
  input.serviceClientFactory = {
    getDirectiveServiceClient() {
      return {
        enqueue(directive) {
          directives.push(directive);
          enqueueCalls += 1;
          if (enqueueCalls === 1) throw new Error('sync directive failure');
          return Promise.reject(new Error('async directive failure'));
        },
      };
    },
  };

  const response = await handler.handle(input);
  assert.equal(response.speech, 'Respuesta final.');
  assert.equal(directives.length, 2);
  assert.equal(
    directives[0].directive.speech,
    '<speak>[redacted] &amp; detalle</speak>'
  );
  assert.deepEqual(progressiveErrors, [
    'sync directive failure',
    'async directive failure',
  ]);
});


test('chunks final answer deltas progressively and removes the spoken prefix from the final response', async () => {
  const spoken = [];
  const chunker = createProgressiveAnswerChunker({
    send: async text => { spoken.push(text); return true; },
    minChunkChars: 10,
    maxChunkChars: 80,
  });
  await chunker.push('Primera frase. ');
  await chunker.push('Segunda frase completa. Resto final');
  await chunker.settle();
  assert.deepEqual(spoken, ['Primera frase. ', 'Segunda frase completa. ']);
  const full = 'Primera frase. Segunda frase completa. Resto final';
  assert.equal(removeSpokenAnswerPrefix(full, chunker.getSpokenPrefix()), 'Resto final');
});

test('does not remove any final text when the spoken progressive prefix does not match exactly', () => {
  assert.equal(removeSpokenAnswerPrefix('Respuesta final completa.', 'Otro texto. '), 'Respuesta final completa.');
});