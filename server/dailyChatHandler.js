'use strict';

const Alexa = require('ask-sdk-core');

function createDailyChatDialogIntent() {
  return {
    name: 'DailyChatIntent',
    confirmationStatus: 'NONE',
    slots: {
      message: {
        name: 'message',
        confirmationStatus: 'NONE',
      },
    },
  };
}

function addContinuousChatDirective(responseBuilder) {
  return responseBuilder
    .addElicitSlotDirective('message', createDailyChatDialogIntent())
    .withShouldEndSession(false);
}

function createProgressiveAnswerChunker({
  send,
  minChunkChars = 18,
  maxChunkChars = 220,
} = {}) {
  if (typeof send !== 'function') throw new TypeError('send is required');
  let buffer = '';
  let spokenPrefix = '';
  let blocked = false;
  let chain = Promise.resolve();

  const chooseChunk = () => {
    if (!buffer || blocked) return '';
    const max = Math.max(40, Number(maxChunkChars) || 220);
    const min = Math.max(1, Math.min(max, Number(minChunkChars) || 18));
    const search = buffer.slice(0, max);
    let boundary = 0;
    const sentence = /[.!?…](?:["')\]]*)?(?:\s+|$)/g;
    let match;
    while ((match = sentence.exec(search))) {
      const end = match.index + match[0].length;
      if (end >= min) boundary = end;
    }
    if (boundary > 0) return buffer.slice(0, boundary);
    if (buffer.length < max) return '';
    let cut = search.lastIndexOf(' ');
    if (cut < min) cut = max;
    else cut += 1;
    return buffer.slice(0, cut);
  };

  const drain = async () => {
    while (!blocked) {
      const chunk = chooseChunk();
      if (!chunk) break;
      const sent = await send(chunk);
      if (!sent) {
        blocked = true;
        break;
      }
      spokenPrefix += chunk;
      buffer = buffer.slice(chunk.length);
    }
  };

  return {
    push(delta) {
      const text = String(delta || '');
      if (!text || blocked) return chain;
      buffer += text;
      chain = chain.then(drain, drain);
      return chain;
    },
    async settle() {
      await chain;
    },
    getSpokenPrefix() {
      return spokenPrefix;
    },
    isBlocked() {
      return blocked;
    },
  };
}

function removeSpokenAnswerPrefix(response, spokenPrefix) {
  const full = String(response || '');
  const prefix = String(spokenPrefix || '');
  if (!prefix || !full.startsWith(prefix)) return full;
  return full.slice(prefix.length).replace(/^\s+/, '');
}
function createProgressiveCommentarySender(handlerInput, {
  speechSanitizer = value => value,
  maxResponses = 5,
  maxSpeechChars = 500,
  expiresAt = Number.POSITIVE_INFINITY,
  onError = () => {},
  onSent = () => {},
} = {}) {
  const requestId = handlerInput?.requestEnvelope?.request?.requestId;
  const serviceClientFactory = handlerInput?.serviceClientFactory;
  const limit = Math.min(5, Math.max(0, Number(maxResponses) || 0));
  const seen = new Set();
  let active = true;
  let sent = 0;

  return {
    send(text) {
      if (!active || sent >= limit || Date.now() >= expiresAt) {
        return Promise.resolve(false);
      }
      let speech = String(speechSanitizer(text) || '').trim();
      if (!speech) return Promise.resolve(false);
      if (speech.length > maxSpeechChars) {
        speech = `${speech.slice(0, Math.max(1, maxSpeechChars - 1))}\u2026`;
      }
      if (seen.has(speech)) return Promise.resolve(false);
      if (!requestId || typeof serviceClientFactory?.getDirectiveServiceClient !== 'function') {
        return Promise.resolve(false);
      }

      let client;
      try {
        client = serviceClientFactory.getDirectiveServiceClient();
      } catch (error) {
        onError(error);
        return Promise.resolve(false);
      }

      seen.add(speech);
      sent += 1;
      const directive = {
        header: { requestId },
        directive: {
          type: 'VoicePlayer.Speak',
          speech: `<speak>${speech}</speak>`,
        },
      };
      let enqueueResult;
      try {
        enqueueResult = client.enqueue(directive);
      } catch (error) {
        onError(error);
        return Promise.resolve(false);
      }
      return Promise.resolve(enqueueResult)
        .then(() => {
          try {
            onSent();
          } catch {
            // Observability hooks must not affect the Alexa response.
          }
          return true;
        })
        .catch(error => {
          onError(error);
          return false;
        });
    },
    stop() {
      active = false;
    },
  };
}

class InMemoryPendingResponseStore {
  constructor({ ttlMs = 10 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  track(userId, promise) {
    const entry = {
      status: 'pending',
      createdAt: Date.now(),
      result: null,
      error: null,
    };
    this.entries.set(userId, entry);
    Promise.resolve(promise).then(
      result => {
        if (this.entries.get(userId) !== entry) return;
        entry.status = 'ready';
        entry.result = result;
      },
      error => {
        if (this.entries.get(userId) !== entry) return;
        entry.status = 'failed';
        entry.error = error;
      }
    );
    return entry;
  }

  get(userId) {
    const entry = this.entries.get(userId) || null;
    if (!entry) return null;
    if (Date.now() - entry.createdAt > this.ttlMs) {
      this.entries.delete(userId);
      return null;
    }
    return entry;
  }

  clear(userId) {
    this.entries.delete(userId);
  }
}

function createDailyChatIntentHandler({
  chatService,
  speechSanitizer = value => value,
  onError = () => {},
  responseTimeoutMs = 6500,
  maxMessageChars = 4000,
  timeoutMayComplete = false,
  pendingResponseStore = null,
  intentPrefixes = {},
  continuousDialog = false,
  progressiveSpeechSanitizer = speechSanitizer,
  progressiveResponseLimit = 5,
  progressiveResponseMaxChars = 500,
  onProgressiveError = () => {},
  onProgressiveSent = () => {},
}) {
  if (!chatService || typeof chatService.send !== 'function') {
    throw new TypeError('chatService must expose send()');
  }
  if (!Number.isInteger(maxMessageChars) || maxMessageChars <= 0) {
    throw new TypeError('maxMessageChars must be a positive integer');
  }

  return {
    canHandle(handlerInput) {
      if (Alexa.getRequestType(handlerInput.requestEnvelope) !== 'IntentRequest') {
        return false;
      }

      const intentName = Alexa.getIntentName(handlerInput.requestEnvelope);
      return intentName === 'DailyChatIntent'
        || Object.prototype.hasOwnProperty.call(intentPrefixes, intentName);
    },

    async handle(handlerInput) {
      const spanish = isSpanishLocale(handlerInput);
      const intentName = Alexa.getIntentName(handlerInput.requestEnvelope);
      const message = Alexa.getSlotValue(handlerInput.requestEnvelope, 'message');
      if (!message || !String(message).trim()) {
        if (continuousDialog) {
          return addContinuousChatDirective(handlerInput.responseBuilder
            .speak(spanish ? 'Decime lo que quieras.' : 'Tell me anything.'))
            .getResponse();
        }
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'No entend\u00ed tu mensaje. Repetilo, por favor.'
            : 'I did not catch your message. Please say it again.')
          .reprompt(spanish
            ? '\u00bfSobre qu\u00e9 quer\u00e9s hablar con Codex?'
            : 'What would you like to discuss with Codex?')
          .withShouldEndSession(false)
          .getResponse();
      }
      const prefix = String(intentPrefixes[intentName] || '').trim();
      const normalizedMessage = prefix
        ? `${prefix} ${String(message).trim()}`
        : String(message).trim();
      if (normalizedMessage.length > maxMessageChars) {
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'El mensaje es demasiado largo. Resumilo y probá de nuevo.'
            : 'That message is too long. Please shorten it and try again.')
          .reprompt(spanish
            ? '¿Sobre qué querés hablar con Codex?'
            : 'What would you like to discuss with Codex?')
          .withShouldEndSession(false)
          .getResponse();
      }

      const userId = handlerInput?.requestEnvelope?.context?.System?.user?.userId;
      if (!userId) {
        throw new Error('Alexa user id is unavailable');
      }

      const progressive = createProgressiveCommentarySender(handlerInput, {
        speechSanitizer: progressiveSpeechSanitizer,
        maxResponses: progressiveResponseLimit,
        maxSpeechChars: progressiveResponseMaxChars,
        expiresAt: Date.now() + Math.max(0, responseTimeoutMs - 350),
        onError: onProgressiveError,
        onSent: onProgressiveSent,
      });

      try {
        let operationPromise;
        const result = await runWithTimeout(
          signal => {
            operationPromise = Promise.resolve(chatService.send({
              userId,
              message: normalizedMessage,
              signal,
              onCommentary: text => progressive.send(text),
            }));
            pendingResponseStore?.track(userId, operationPromise);
            return operationPromise;
          },
          responseTimeoutMs
        );
        pendingResponseStore?.clear(userId);
        const speech = speechSanitizer(result.response || '');
        if (!speech) {
          throw new Error('Codex returned an empty response');
        }

        if (continuousDialog) {
          return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech))
            .getResponse();
        }
        return handlerInput.responseBuilder
          .speak(speech)
          .reprompt(spanish
            ? '\u00bfQu\u00e9 quer\u00e9s preguntarle a Codex ahora?'
            : 'What would you like to ask Codex next?')
          .withShouldEndSession(false)
          .getResponse();
      } catch (error) {
        if (error.code === 'CODEX_CHAT_TIMEOUT' || error.code === 'CODEX_DESKTOP_PENDING') {
          if (timeoutMayComplete && pendingResponseStore) {
            const prompt = spanish
              ? 'Sigo con eso. Podés decirme ya en unos segundos, o preguntarme otra cosa.'
              : 'I am still on it. You can say ready in a few seconds, or ask me something else.';
            return handlerInput.responseBuilder
              .speak(prompt)
              .reprompt(spanish ? 'Decime ya cuando quieras que lo revise.' : 'Say ready when you want me to check it.')
              .withShouldEndSession(false)
              .getResponse();
          }
          return handlerInput.responseBuilder
            .speak(timeoutMayComplete
              ? (spanish
                  ? 'Envié el mensaje a tu chat de Codex Desktop, pero la respuesta todavía no terminó. Podés verla allí cuando termine.'
                  : 'I sent the message to your Codex Desktop chat, but the answer is still running. You can see it there when it finishes.')
              : (spanish
                  ? 'La consulta tardó demasiado y la cancelé. Intentá de nuevo con un mensaje más corto.'
                  : 'That took too long, so I canceled the request. Please try again with a shorter message.'))
            .withShouldEndSession(true)
            .getResponse();
        }
        pendingResponseStore?.clear(userId);
        if (isCodexAuthError(error)) {
          return handlerInput.responseBuilder
            .speak(spanish
              ? 'Codex necesita que vuelvas a iniciar sesión en la computadora que ejecuta este servicio.'
              : 'Codex needs you to sign in again on the computer running this service.')
            .withShouldEndSession(true)
            .getResponse();
        }
        if (error.code === 'CODEX_BUSY') {
          return handlerInput.responseBuilder
            .speak(spanish
              ? 'Codex está ocupado ahora. Intentá de nuevo en un momento.'
              : 'Codex is busy right now. Please try again in a moment.')
            .withShouldEndSession(true)
            .getResponse();
        }

        onError(error);
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'No pude conectarme con Codex ahora. Intentá de nuevo en un momento.'
            : 'I could not reach Codex right now. Please try again in a moment.')
          .withShouldEndSession(true)
          .getResponse();
      } finally {
        progressive.stop();
      }
    },
  };
}

function createReadLastResponseIntentHandler({
  pendingResponseStore,
  speechSanitizer = value => value,
  continuousDialog = false,
}) {
  if (!pendingResponseStore || typeof pendingResponseStore.get !== 'function') {
    throw new TypeError('pendingResponseStore must expose get()');
  }

  return {
    canHandle(handlerInput) {
      return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
        && Alexa.getIntentName(handlerInput.requestEnvelope) === 'ReadLastResponseIntent';
    },

    handle(handlerInput) {
      const spanish = isSpanishLocale(handlerInput);
      const userId = handlerInput?.requestEnvelope?.context?.System?.user?.userId;
      if (!userId) throw new Error('Alexa user id is unavailable');
      const entry = pendingResponseStore.get(userId);

      if (!entry) {
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'No tengo ninguna respuesta pendiente de Codex.'
            : 'There is no pending Codex response.')
          .withShouldEndSession(false)
          .getResponse();
      }

      if (entry.status === 'pending') {
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'Sigo con eso. Decime ya en un momento, o preguntame otra cosa.'
            : 'I am still on it. Say ready in a moment, or ask me something else.')
          .reprompt(spanish ? 'Decime ya cuando quieras que lo revise.' : 'Say ready when you want me to check it.')
          .withShouldEndSession(false)
          .getResponse();
      }

      pendingResponseStore.clear(userId);
      if (entry.status === 'failed') {
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'Codex no pudo terminar esa respuesta. Intentá de nuevo.'
            : 'Codex could not finish that response. Please try again.')
          .withShouldEndSession(false)
          .getResponse();
      }

      const speech = speechSanitizer(entry.result?.response || '');
      if (!speech) {
        return handlerInput.responseBuilder
          .speak(spanish
            ? 'Codex terminó, pero no devolvió texto para leer.'
            : 'Codex finished, but there was no text to read.')
          .withShouldEndSession(false)
          .getResponse();
      }

      if (continuousDialog) {
        return addContinuousChatDirective(handlerInput.responseBuilder.speak(speech))
          .getResponse();
      }
      return handlerInput.responseBuilder
        .speak(speech)
        .reprompt(spanish
          ? '\u00bfQu\u00e9 quer\u00e9s preguntarle a Codex ahora?'
          : 'What would you like to ask Codex next?')
        .withShouldEndSession(false)
        .getResponse();
    },
  };
}

function createFallbackIntentHandler({ continuousDialog = false } = {}) {
  return {
    canHandle(handlerInput) {
      return Alexa.getRequestType(handlerInput.requestEnvelope) === 'IntentRequest'
        && Alexa.getIntentName(handlerInput.requestEnvelope) === 'AMAZON.FallbackIntent';
    },

    handle(handlerInput) {
      const spanish = isSpanishLocale(handlerInput);
      if (continuousDialog) {
        return addContinuousChatDirective(handlerInput.responseBuilder
          .speak(spanish
            ? 'No pude capturar esa frase. Decimela de nuevo.'
            : 'I could not capture that phrase. Say it again.'))
          .getResponse();
      }
      return handlerInput.responseBuilder
        .speak(spanish
          ? 'No entend\u00ed tu mensaje. Repetilo, por favor.'
          : 'I did not catch your message. Please say it again.')
        .reprompt(spanish
          ? '\u00bfSobre qu\u00e9 quer\u00e9s hablar con Codex?'
          : 'What would you like to discuss with Codex?')
        .withShouldEndSession(false)
        .getResponse();
    },
  };
}

function isCodexAuthError(error) {
  const message = String(error?.message || error || '');
  return /\b401\b|unauthorized|authentication token|sign in again|login required|not logged in|not authenticated|authentication required|\bcodex\s+login\b|(?:access|refresh)?\s*token\s+(?:has\s+)?expired|expired\s+(?:access|refresh)?\s*token/i.test(message);
}

function isSpanishLocale(handlerInput) {
  const locale = handlerInput?.requestEnvelope?.request?.locale;
  return typeof locale === 'string' && locale.toLowerCase().startsWith('es-');
}

function runWithTimeout(operation, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new TypeError('responseTimeoutMs must be a positive number'));
  }

  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error('Codex daily chat exceeded the Alexa response window');
      error.code = 'CODEX_CHAT_TIMEOUT';
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });

  return Promise.race([
    Promise.resolve().then(() => operation(controller.signal)),
    timeout,
  ]).finally(() => clearTimeout(timer));
}

module.exports = {
  addContinuousChatDirective,
  createDailyChatDialogIntent,
  createProgressiveAnswerChunker,
  createProgressiveCommentarySender,
  removeSpokenAnswerPrefix,
  InMemoryPendingResponseStore,
  createDailyChatIntentHandler,
  createFallbackIntentHandler,
  createReadLastResponseIntentHandler,
};


