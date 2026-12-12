import test from 'node:test';
import assert from 'node:assert/strict';
import { resizeRegion, translateAnnotation, boundedScreenRect } from '../src/snap-geometry.js';
import { normalizeReasoningMode, supportsClaudeXHigh, commandPrompt, REASONING_MODES } from '../src/chat-preferences.js';
import { sanitizeQuickChatSettings } from '../src/settings-validation.js';

test('all explicit reasoning levels and legacy preferences are normalized', () => {
  for (const mode of REASONING_MODES) assert.equal(normalizeReasoningMode(mode), mode);
  assert.equal(normalizeReasoningMode('auto'), 'default');
  assert.equal(normalizeReasoningMode('on'), 'medium');
  assert.equal(normalizeReasoningMode('unknown'), 'default');
  const settings = sanitizeQuickChatSettings({ systemPrompt: 'Проверка', reasoningModes: {'p::a': 'low', 'p::b': 'xhigh', 'p::c': 'on', 'p::d': 'invalid'} });
  assert.deepEqual(settings.reasoningModes, {'p::a': 'low', 'p::b': 'xhigh', 'p::c': 'on'});
  assert.equal(settings.systemPrompt, 'Проверка');
  assert.equal(sanitizeQuickChatSettings({ systemPrompt: 'x'.repeat(3001) }).systemPrompt.length, 3000);
});
test('Claude XHigh model capability is model-specific', () => {
  for (const model of ['claude-opus-4-7', 'claude-opus-4-8-20261201', 'claude-sonnet-5', 'claude-haiku-5-5', 'claude-fable-5-2']) assert.equal(supportsClaudeXHigh(model), true);
  for (const model of ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-50', 'claude-haiku-4-5', '']) assert.equal(supportsClaudeXHigh(model), false);
});
test('editing a quick command does not mutate the preset or another command', () => {
  const command = {id: 'proofread', prompt: 'default'};
  assert.equal(commandPrompt(command, {id: 'proofread', prompt: 'edited'}), 'edited');
  assert.equal(commandPrompt(command, {id: 'other', prompt: 'wrong'}), 'default');
  assert.equal(commandPrompt(command, null), 'default');
  assert.equal(command.prompt, 'default');
});
test('all eight region handles resize without moving the opposite edge', () => {
  const original = {left: 100, top: 100, width: 200, height: 100};
  for (const h of ['n','ne','e','se','s','sw','w','nw']) {
    const next = resizeRegion(original, h, 20, 10, 800, 600);
    assert.equal(next.left, h.includes('w') ? 120 : 100);
    assert.equal(next.top, h.includes('n') ? 110 : 100);
    assert.equal(next.left + next.width, h.includes('e') ? 320 : 300);
    assert.equal(next.top + next.height, h.includes('s') ? 210 : 200);
  }
  assert.deepEqual(resizeRegion(original, 'nw', -500, -500, 800, 600), {left:0, top:0, width:300, height:200});
  assert.deepEqual(resizeRegion(original, 'se', -1000, -1000, 800, 600), {left:100, top:100, width:5, height:5});
});
test('annotation translation preserves screen positions for each geometry type', () => {
  for (const item of [{type:'text',x:10,y:20},{type:'highlight',points:[{x:10,y:20}]},{type:'step',x1:10,y1:20,x2:30,y2:40,tailX:0,tailY:50,tailBendX:5,tailBendY:45},{type:'image',x1:10,y1:20,x2:50,y2:60,src:'data:fixture'},{type:'arrow',x1:10,y1:20,x2:50,y2:60},{type:'blur',x1:10,y1:20,x2:50,y2:60},{type:'shape',x1:10,y1:20,x2:50,y2:60},{type:'cursor',x1:10,y1:20,x2:50,y2:60}]) {
    const copy = structuredClone(item);
    const next = translateAnnotation(item, -20, 30);
    assert.deepEqual(translateAnnotation(next, 20, -30), item);
    assert.deepEqual(item, copy);
  }
});
test('screen image crop can start outside the screenshot and is clamped to full display', () => {
  assert.deepEqual(boundedScreenRect({x:900,y:500},{x:700,y:400},1920,1080), {left:700,top:400,width:200,height:100});
  assert.deepEqual(boundedScreenRect({x:100,y:100},{x:-50,y:1200},1920,1080), {left:0,top:100,width:100,height:980});
});
