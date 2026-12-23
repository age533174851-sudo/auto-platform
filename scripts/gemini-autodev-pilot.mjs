import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const endpoint = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';
const baseline = 'export const label = s => s + " | cache";';
const prompt = 'Synthetic JavaScript fixture: ' + baseline +
  ' Preserve all input text. If the full cache marker is already at the end, do not add it again. ' +
  'A marker elsewhere must not prevent the append. Pick which boundary to check. ' +
  'Return JSON with only one field named boundary, either start or end.';

const cases = [
  ['', ' | cache'],
  ['News', 'News | cache'],
  ['News | cache', 'News | cache'],
  [' | cache', ' | cache'],
  [' | cache edition', ' | cache edition | cache'],
  ['News | cacheX', 'News | cacheX | cache'],
];
const candidates = new Map([
  ['start', 'export const label = s => s.startsWith(" | cache") ? s : s + " | cache";'],
  ['end', 'export const label = s => s.endsWith(" | cache") ? s : s + " | cache";'],
]);

export function pickEdit(response) {
  if (response?.promptFeedback?.blockReason || !Array.isArray(response?.candidates) || response.candidates.length !== 1) {
    throw new Error('INVALID_RESPONSE');
  }
  const c = response.candidates[0];
  if (c?.finishReason !== 'STOP' || c.content?.role !== 'model' || !Array.isArray(c.content.parts)) {
    throw new Error('INCOMPLETE_RESPONSE');
  }
  if (c.content.parts.some(p => !p || typeof p.text !== 'string' ||
    Object.keys(p).some(k => !['text', 'thought', 'thoughtSignature'].includes(k)) ||
    ('thought' in p && typeof p.thought !== 'boolean'))) throw new Error('INVALID_PART');
  const raw = c.content.parts.filter(p => p.thought !== true).map(p => p.text).join('').trim();
  if (raw.length > 64 || !/^\{\s*"boundary"\s*:\s*"(?:start|end)"\s*\}$/.test(raw)) throw new Error('INVALID_EDIT');
  return JSON.parse(raw).boundary;
}

export async function requestEdit(key, transport = fetch) {
  if (typeof key !== 'string' || !key.trim()) throw new Error('MISSING_PILOT_KEY');
  let res;
  try {
    res = await transport(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 256,
          responseMimeType: 'application/json',
        },
      }),
    });
  } catch {
    throw new Error('TRANSPORT_ERROR');
  }
  if (!res.ok) throw new Error(Number.isInteger(res.status) ? 'HTTP_' + res.status : 'HTTP_ERROR');
  let decoded;
  try { decoded = await res.json(); } catch { throw new Error('INVALID_JSON'); }
  return pickEdit(decoded);
}

async function verifyKnownFixture(source) {
  // This executable text comes only from this module, never from the model.
  assert.ok(source === baseline || [...candidates.values()].includes(source));
  const { label } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  return cases.filter(([input, expected]) => label(input) === expected).length;
}

export async function runPilot(key, transport = fetch) {
  const before = await verifyKnownFixture(baseline);
  assert.ok(before < cases.length, 'BASELINE_DID_NOT_FAIL');
  const edit = await requestEdit(key, transport);
  const after = await verifyKnownFixture(candidates.get(edit));
  if (after !== cases.length) throw new Error('REGRESSION_FAILED');
  return { before, after, cases: cases.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.GEMINI_AUTODEV_FREE_PILOT_KEY;
  delete process.env.GEMINI_AUTODEV_FREE_PILOT_KEY;
  try {
    const { before, after, cases } = await runPilot(key);
    console.log('GEMINI_FIXTURE_PASS: ' + before + '/' + cases + ' -> ' + after + '/' + cases);
  } catch (error) {
    const msg = error?.message || '';
    const safe = /^(?:MISSING_PILOT_KEY|TRANSPORT_ERROR|HTTP_(?:[0-9]{3}|ERROR)|INVALID_(?:JSON|RESPONSE|PART|EDIT)|INCOMPLETE_RESPONSE|REGRESSION_FAILED|BASELINE_DID_NOT_FAIL)$/.test(msg);
    console.error(safe ? msg : 'PILOT_FAILED');
    process.exitCode = 1;
  }
}
