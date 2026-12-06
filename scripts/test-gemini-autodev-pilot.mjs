import test from 'node:test';
import assert from 'node:assert/strict';
import { pickEdit, requestEdit, runPilot } from './gemini-autodev-pilot.mjs';

const reply = (text, finishReason = 'STOP') => ({
  candidates: [{ finishReason, content: { role: 'model', parts: [{ text }] } }],
});
const end = '{"boundary":"end"}';
const start = '{"boundary":"start"}';
const mock = (text, status = 200) => async () => ({
  ok: status === 200, status, json: async () => reply(text),
});

test('known fixture is red; valid proposal passes all behavior cases', async () => {
  assert.deepEqual(await runPilot('fixture-key', mock(end)), { before: 4, after: 6, cases: 6 });
});
test('valid shape with wrong boundary fails verification', async () => {
  await assert.rejects(runPilot('fixture-key', mock(start)), /REGRESSION_FAILED/);
});
test('one request, fixed endpoint, header auth, bounded output, no tools or answer in input', async () => {
  let n = 0;
  const result = await requestEdit('fixture-key', async (url, req) => {
    n++;
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
    assert.equal(req.redirect, 'error');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers['x-goog-api-key'], 'fixture-key');
    const body = JSON.parse(req.body);
    assert.deepEqual(Object.keys(body).sort(), ['contents', 'generationConfig']);
    assert.equal(body.generationConfig.maxOutputTokens, 256);
    assert.ok(!req.body.includes('fixture-key') && !req.body.includes('endsWith('));
    return mock(end)();
  });
  assert.equal(n, 1);
  assert.equal(result, 'end');
});
test('missing dedicated key never makes a request', async () => {
  let calls = 0;
  await assert.rejects(requestEdit('', () => { calls++; }), /MISSING_PILOT_KEY/);
  assert.equal(calls, 0);
});
test('429 fails with one call and does not inspect body', async () => {
  let calls = 0;
  await assert.rejects(requestEdit('fixture-key', async () => {
    calls++;
    return { ok: false, status: 429, json: () => assert.fail() };
  }), /HTTP_429/);
  assert.equal(calls, 1);
});
test('transport details are not relayed', async () => {
  await assert.rejects(requestEdit('fixture-key', async () => { throw Error('fixture-key'); }), { message: 'TRANSPORT_ERROR' });
});
test('incomplete or missing finish reasons fail closed', () => {
  assert.throws(() => pickEdit(reply(end, 'MAX_TOKENS')), /INCOMPLETE/);
  const r = reply(end);
  delete r.candidates[0].finishReason;
  assert.throws(() => pickEdit(r), /INCOMPLETE/);
});
test('candidate multiplicity and blocked feedback fail closed', () => {
  const r = reply(end);
  assert.throws(() => pickEdit({ candidates: [...r.candidates, ...r.candidates] }), /INVALID_RESPONSE/);
  assert.throws(() => pickEdit({ ...r, promptFeedback: { blockReason: 'SAFETY' } }), /INVALID_RESPONSE/);
});
test('thoughts ignored; tool calls and unsafe authorization shape rejected', () => {
  const r = reply(end);
  r.candidates[0].content.parts.unshift({ text: 'private', thought: true });
  assert.equal(pickEdit(r), 'end');
  r.candidates[0].content.parts.push({ text: '', functionCall: { name: 'write' } });
  assert.throws(() => pickEdit(r), /INVALID_PART/);
});
test('paths, code, extra keys, duplicate keys, oversized and decorated output rejected', () => {
  for (const raw of [
    '{"boundary":"end","path":"app.js"}',
    '{"boundary":"end","boundary":"end"}',
    '{"boundary":"eval()"}',
    '~~~json\n' + end + '\n~~~',
    '{' + ' '.repeat(100) + '"boundary":"end"}',
  ]) assert.throws(() => pickEdit(reply(raw)), /INVALID_EDIT/);
});
