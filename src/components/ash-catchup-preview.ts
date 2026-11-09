import type { AshMacMemoryRecord } from '../lib/ash-mac-memory-types';

const openSavedUpdate = 'Open the saved update to read this reference.';

/** Display only. The disclosure and selected-reference resolver keep the original text. */
export function ashCatchUpPreview(record: Pick<AshMacMemoryRecord, 'kind' | 'outcome' | 'text'>): string {
  if (record.kind === 'background_run') {
    const preamble = `Recorded outcome: ${record.outcome.replaceAll('_', ' ')}. The retained assistant report follows; individual action claims have not been independently verified.\n\n`;
    if (record.text.startsWith(preamble)) return record.text.slice(preamble.length).trimStart() || openSavedUpdate;
    return record.text;
  }

  const opening = /^---\r?\n/u.exec(record.text);
  if (!opening) return record.text;
  const afterOpening = record.text.slice(opening[0].length);
  const closing = /(?:^|\r?\n)---(?:\r?\n|$)/u.exec(afterOpening);
  // The bounded excerpt may contain only part of its metadata. Do not guess a body.
  if (!closing) return openSavedUpdate;
  return afterOpening.slice(closing.index + closing[0].length).trimStart() || openSavedUpdate;
}
