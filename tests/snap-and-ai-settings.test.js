import test from 'node:test';
import assert from 'node:assert/strict';
import { visualPreferencePatch, mergeToolPreferences, applyToolPreferences } from '../src/snap-preferences.js';
import { distanceToSegment, strokeSegment } from '../src/snap-geometry.js';
import { normalizeDimPercent, sanitizeProviderList } from '../src/settings-validation.js';

test('MicroSnap remembers tool settings independently across serialized sessions', () => {
  let prefs = mergeToolPreferences({}, 'arrow', {borderWidth:4, borderColor:'#FF0000', opacity:55});
  prefs = mergeToolPreferences(prefs, 'line', {borderWidth:2, borderColor:'#0000FF'});
  prefs = mergeToolPreferences(prefs, 'arrow', {opacity:80});
  const next = JSON.parse(JSON.stringify(prefs));
  const arrow = applyToolPreferences({type:'arrow', x1:5, y1:7, borderWidth:3}, next);
  const line = applyToolPreferences({type:'line', x1:8, borderWidth:3}, next);
  assert.deepEqual(arrow, {type:'arrow', x1:5, y1:7, borderWidth:4, borderColor:'#FF0000', opacity:80});
  assert.deepEqual(line, {type:'line', x1:8, borderWidth:2, borderColor:'#0000FF'});
});
test('preferences exclude content, coordinates, numbering and invalid values', () => {
  assert.deepEqual(visualPreferencePatch({text:'private',src:'data:image/png;base64,test',x1:42,points:[{x:1,y:2}],step:7,tailX:1,borderWidth:65,color:'invalid',opacity:NaN,bold:true,fontSize:32}), {bold:true,fontSize:32});
  assert.deepEqual(mergeToolPreferences({}, 'select', {borderWidth:4}), {});
  assert.deepEqual(applyToolPreferences({type:'text',text:'new'}, {text:{text:'old',bold:false}}), {type:'text',text:'new',bold:false});
});
test('line uses a single straight path and accurate segment hit-testing', () => {
  const calls = [];
  const context = Object.fromEntries(['beginPath','moveTo','lineTo','stroke'].map(name=>[name,(...args)=>calls.push([name,...args])]));
  const item = {type:'line',x1:0,y1:0,x2:100,y2:100};
  strokeSegment(context,item);
  assert.deepEqual(calls,[['beginPath'],['moveTo',0,0],['lineTo',100,100],['stroke']]);
  assert.equal(distanceToSegment({x:50,y:50},item),0);
  assert.ok(distanceToSegment({x:0,y:100},item)>70);
  assert.equal(distanceToSegment({x:110,y:100},item),10);
  assert.equal(distanceToSegment({x:3,y:4},{x1:0,y1:0,x2:0,y2:0}),5);
});
test('dimming accepts exact zero and one hundred, clamps and preserves legacy defaults', () => {
  for (const [value,expected] of [[0,0],[100,100],[50,50],[-1,0],[101,100],[undefined,72],[null,72],[3.5,72],['50',72]]) assert.equal(normalizeDimPercent(value,72),expected);
  assert.equal(normalizeDimPercent(undefined,0),0);
});
test('Ollama and LM Studio survive shared provider settings normalization', () => {
  const providers = sanitizeProviderList([{id:'ollama',type:'ollama',baseUrl:'http://localhost:11434/v1',models:[{id:'local-model',enabled:true}]},{id:'lm',type:'lm-studio',baseUrl:'http://localhost:1234/v1',models:[{id:'test',enabled:true}]}]);
  assert.deepEqual(providers.map(p=>[p.type,p.baseUrl,p.hasApiKey,p.models[0].id]), [['ollama','http://localhost:11434/v1',false,'local-model'],['lm-studio','http://localhost:1234/v1',false,'test']]);
});
