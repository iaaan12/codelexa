const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('keeps AMAZON.SearchQuery slots at the end of every sample', () => {
  const modelDirectory = path.resolve(__dirname, '..', 'skill-package', 'interactionModels', 'custom');
  const modelFiles = fs.readdirSync(modelDirectory).filter(file => file.endsWith('.json'));

  for (const modelFile of modelFiles) {
    const model = JSON.parse(fs.readFileSync(path.join(modelDirectory, modelFile), 'utf8'));
    for (const intent of model.interactionModel.languageModel.intents) {
      const searchQuerySlots = new Set(
        (intent.slots || [])
          .filter(slot => slot.type === 'AMAZON.SearchQuery')
          .map(slot => slot.name)
      );

      for (const sample of intent.samples || []) {
        for (const slotName of searchQuerySlots) {
          if (sample.includes(`{${slotName}}`)) {
            assert.equal(
              sample.trim().endsWith(`{${slotName}}`),
              true,
              `${modelFile}/${intent.name} must end its SearchQuery sample with {${slotName}}: ${sample}`
            );
          }
        }
      }
    }
  }
});

test('publishes only the OAuth daily-chat intents and safe built-ins', () => {
  const modelDirectory = path.resolve(__dirname, '..', 'skill-package', 'interactionModels', 'custom');
  const allowed = new Set([
    'DailyChatIntent',
    'RememberIntent',
    'WhatQuestionIntent',
    'WhichQuestionIntent',
    'HowQuestionIntent',
    'WhyQuestionIntent',
    'WhereQuestionIntent',
    'WhenQuestionIntent',
    'WhoQuestionIntent',
    'AMAZON.HelpIntent',
    'AMAZON.FallbackIntent',
    'AMAZON.CancelIntent',
    'AMAZON.StopIntent',
  ]);

  for (const modelFile of fs.readdirSync(modelDirectory).filter(file => file.endsWith('.json'))) {
    const model = JSON.parse(fs.readFileSync(path.join(modelDirectory, modelFile), 'utf8'));
    const names = model.interactionModel.languageModel.intents.map(intent => intent.name);
    assert.deepEqual(names.filter(name => !allowed.has(name)), [], `${modelFile} publishes a legacy intent`);
  }
});


test('does not publish a separate last-response intent that can steal free-form questions', () => {
  const modelDirectory = path.resolve(__dirname, '..', 'skill-package', 'interactionModels', 'custom');
  for (const modelFile of fs.readdirSync(modelDirectory).filter(file => file.endsWith('.json'))) {
    const model = JSON.parse(fs.readFileSync(path.join(modelDirectory, modelFile), 'utf8'));
    const names = model.interactionModel.languageModel.intents.map(intent => intent.name);
    assert.equal(names.includes('ReadLastResponseIntent'), false, modelFile + ' must route recovery through DailyChatIntent');
  }
});

test('configures DailyChatIntent as a free-form dialog slot', () => {
  const modelDirectory = path.resolve(__dirname, '..', 'skill-package', 'interactionModels', 'custom');
  for (const modelFile of fs.readdirSync(modelDirectory).filter(file => file.endsWith('.json'))) {
    const model = JSON.parse(fs.readFileSync(path.join(modelDirectory, modelFile), 'utf8'));
    const daily = model.interactionModel.languageModel.intents.find(intent => intent.name === 'DailyChatIntent');
    assert.deepEqual(daily.slots.find(slot => slot.name === 'message').samples, ['{message}']);
    const dialog = model.interactionModel.dialog.intents.find(intent => intent.name === 'DailyChatIntent');
    assert.equal(dialog.slots.find(slot => slot.name === 'message').elicitationRequired, true);
  }
});
