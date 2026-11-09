import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ashCatchUpPreview } from '../src/components/ash-catchup-preview';

test('report previews reveal content behind the exact exporter preamble without altering the saved excerpt', () => {
  const preamble = 'Recorded outcome: succeeded. The retained assistant report follows; individual action claims have not been independently verified.\n\n';
  const record = { kind: 'background_run' as const, outcome: 'succeeded' as const, text: preamble + 'A useful background update.' };
  assert.equal(ashCatchUpPreview(record), 'A useful background update.');
  assert.equal(record.text, preamble + 'A useful background update.');
  assert.equal(ashCatchUpPreview({ ...record, outcome: 'failed' }), record.text, 'mismatched outcome is not assumed to be boilerplate');
  const noReport = 'Recorded outcome: succeeded. No retained assistant report is available.';
  assert.equal(ashCatchUpPreview({ ...record, text: noReport }), noReport, 'missing-evidence notices stay visible');
  assert.equal(ashCatchUpPreview({ ...record, text: 'Owner wrote: ' + record.text }), 'Owner wrote: ' + record.text, 'only an exact leading preamble is removed');
});

test('memory previews omit complete leading metadata while keeping body text and the original intact', () => {
  const record = { kind: 'memory_file' as const, outcome: 'saved' as const, text: '---\ntitle: Synthetic\ntags: [memory]\n---\n\nThe useful saved memory.\n---\nKeep this body separator.' };
  assert.equal(ashCatchUpPreview(record), 'The useful saved memory.\n---\nKeep this body separator.');
  assert.ok(record.text.startsWith('---\ntitle: Synthetic'));
  assert.equal(ashCatchUpPreview({ ...record, text: '---\r\ntitle: Synthetic\r\n---\r\n\r\nWindows line endings.' }), 'Windows line endings.');
  assert.equal(ashCatchUpPreview({ ...record, text: 'Plain memory.\n---\nThis is body content.' }), 'Plain memory.\n---\nThis is body content.');
});

test('truncated or bodyless metadata offers an honest fallback instead of a guessed preview', () => {
  const record = { kind: 'memory_file' as const, outcome: 'saved' as const, text: '---\ntitle: Synthetic\ndescription: ' + 'metadata '.repeat(150) };
  assert.equal(ashCatchUpPreview(record), 'Open the saved update to read this reference.');
  assert.equal(ashCatchUpPreview({ ...record, text: '---\ntitle: Synthetic\n---' }), 'Open the saved update to read this reference.');
  assert.equal(ashCatchUpPreview({ ...record, text: '---\ntitle: Synthetic\n----\nNot an exact closing delimiter.' }), 'Open the saved update to read this reference.');
});
