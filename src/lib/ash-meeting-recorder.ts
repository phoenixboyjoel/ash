/** Browser-only audio buffering. Uploads are ordered; a failed sequence is retained
 * and only retried by an explicit owner action using exactly the same bytes. */
export const MEETING_AUDIO_PART_BYTES = 4 * 1024 * 1024;
export const MEETING_AUDIO_BACKLOG_BYTES = 16 * 1024 * 1024;
export const MEETING_AUDIO_MAX_BYTES = 128 * 1024 * 1024;
export const MEETING_AUDIO_MAX_SECONDS = 2 * 60 * 60;

/** Import formats are intentionally identical to the offline decoder's allowlist.
 * A browser can omit File.type or label audio-only WebM as video/webm. */
export function meetingImportMime(filename: string): 'audio/webm' | 'audio/wav' {
  if (/\.webm$/i.test(filename)) return 'audio/webm';
  if (/\.wav$/i.test(filename)) return 'audio/wav';
  throw new Error('Choose a WebM or WAV audio recording. Other formats are not supported yet.');
}
/** Synchronous so the actual download remains inside a fresh user click. */
export function meetingDownloadBlob(blob: Blob, sourceFilename?: string): Blob {
  const supplied = blob.type.split(';')[0].trim().toLowerCase();
  const mime = sourceFilename ? meetingImportMime(sourceFilename)
    : supplied === 'audio/webm' ? 'audio/webm'
      : ['audio/wav', 'audio/wave', 'audio/x-wav', 'audio/vnd.wave'].includes(supplied) ? 'audio/wav' : null;
  if (!mime) throw new Error('The recovery audio format needs checking before it can be downloaded.');
  return blob.slice(0, blob.size, mime);
}
export function meetingDownloadFilename(title: string, mimeType: string): string {
  if (mimeType !== 'audio/webm' && mimeType !== 'audio/wav') throw new Error('The audio download format is not supported.');
  // The prefix also prevents Windows device filenames such as CON or NUL.
  const base = `ASH meeting - ${title.replace(/[^a-z0-9 _-]/gi, '').trim() || 'Recording'}`.slice(0, 100).trimEnd();
  return `${base}.${mimeType === 'audio/wav' ? 'wav' : 'webm'}`;
}
/** Recovery preparation happens before the separate Save button is enabled.
 * Inspect the container header, since older recovery metadata may lack a MIME
 * type or incorrectly default a WAV import to WebM. The bytes are unchanged. */
export async function prepareMeetingRecoveryAudio(blob: Blob): Promise<Blob> {
  if (!blob.size) throw new Error('This session contains no captured audio.');
  const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const wav = header.length >= 12 && String.fromCharCode(...header.slice(0, 4)) === 'RIFF' && String.fromCharCode(...header.slice(8, 12)) === 'WAVE';
  const webm = header.length >= 4 && [0x1a, 0x45, 0xdf, 0xa3].every((value, index) => header[index] === value);
  if (!wav && !webm) throw new Error('The recovery copy is not a recognized WebM or WAV recording. Its stored bytes have been kept.');
  return blob.slice(0, blob.size, wav ? 'audio/wav' : 'audio/webm');
}

export class MeetingAudioBuffer {
  readonly chunks: Blob[] = [];
  bytes = 0;
  uploadedBytes = 0;
  uploadedChunks = 0;
  error: Error | null = null;
  private savedChunks = 0;
  private running: Promise<void> | null = null;
  private stopped = false;
  constructor(private readonly options: {
    backup: (sequence: number, data: Blob) => Promise<void>;
    upload: (sequence: number, data: Blob) => Promise<{ nextSequence: number; bytes: number }>;
    changed: () => void;
    stopCapture: (reason: string) => void;
  }) {}

  add(data: Blob) {
    if (!data.size) return;
    for (let offset = 0; offset < data.size; offset += MEETING_AUDIO_PART_BYTES)
      this.chunks.push(data.slice(offset, offset + MEETING_AUDIO_PART_BYTES, data.type));
    this.bytes += data.size;
    if (!this.stopped && (this.bytes - this.uploadedBytes >= MEETING_AUDIO_BACKLOG_BYTES || this.bytes >= MEETING_AUDIO_MAX_BYTES - MEETING_AUDIO_PART_BYTES)) {
      this.stopped = true;
      this.options.stopCapture(this.bytes >= MEETING_AUDIO_MAX_BYTES - MEETING_AUDIO_PART_BYTES
        ? 'The recording reached its size limit. Capture stopped; finishing the saved audio.'
        : 'Saving is falling behind. Capture stopped so the remaining audio can be saved.');
    }
    this.options.changed();
    this.start();
  }
  private start() {
    if (this.running || this.error) return;
    this.running = this.run().finally(() => { this.running = null; });
  }
  private async run() {
    try {
      // Backup always runs before upload. A network failure still backs up every
      // chunk already received, including the recorder's final stop event.
      while (this.savedChunks < this.chunks.length) {
        await this.options.backup(this.savedChunks, this.chunks[this.savedChunks]);
        this.savedChunks++;
      }
      while (this.uploadedChunks < this.chunks.length) {
        while (this.savedChunks < this.chunks.length) {
          await this.options.backup(this.savedChunks, this.chunks[this.savedChunks]);
          this.savedChunks++;
        }
        if (this.bytes > MEETING_AUDIO_MAX_BYTES) throw new Error('The recording exceeds 128 MB. Download the recovery copy and split it before importing.');
        const data = this.chunks[this.uploadedChunks];
        const result = await this.options.upload(this.uploadedChunks, data);
        if (result.nextSequence !== this.uploadedChunks + 1 || result.bytes !== this.uploadedBytes + data.size)
          throw new Error('The saved audio receipt did not match. The recovery copy has been kept.');
        this.uploadedChunks++; this.uploadedBytes += data.size; this.options.changed();
      }
    } catch (error) {
      this.error = error instanceof Error ? error : new Error('The audio could not be saved.');
      this.options.stopCapture(this.error.message); this.options.changed();
      // Do not retry a failed upload automatically. Still preserve later chunks.
      try {
        while (this.savedChunks < this.chunks.length) {
          await this.options.backup(this.savedChunks, this.chunks[this.savedChunks]); this.savedChunks++;
        }
      } catch { /* The in-memory download remains available if browser storage is full. */ }
    }
  }
  async drain() {
    do { this.start(); await this.running; } while (!this.error && this.uploadedChunks < this.chunks.length);
    if (this.error) throw this.error;
    if (!this.bytes) throw new Error('No audio was captured. Start a new recording or import an audio file.');
  }
  async retry() { await this.running; this.error = null; return this.drain(); }
  blob(type = 'audio/webm') { return new Blob(this.chunks, { type }); }
  async preserveRemaining() {
    await this.running;
    while (this.savedChunks < this.chunks.length) {
      await this.options.backup(this.savedChunks, this.chunks[this.savedChunks]); this.savedChunks++;
    }
  }
}

export type MeetingRecovery = { id: string; title: string; mimeType: string; createdAt: string };
let database: Promise<IDBDatabase> | undefined;
function recoveryDatabase() {
  if (!database) database = new Promise<IDBDatabase>((resolve, reject) => {
    const opening = indexedDB.open('ash-meeting-audio-recovery', 1);
    opening.onupgradeneeded = () => {
      opening.result.createObjectStore('sessions', { keyPath: 'id' });
      opening.result.createObjectStore('chunks', { keyPath: ['meetingId', 'sequence'] }).createIndex('meetingId', 'meetingId');
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(new Error('Local audio recovery storage is unavailable.'));
    opening.onblocked = () => reject(new Error('Close older ASH tabs to enable audio recovery storage.'));
  }).catch(error => { database = undefined; throw error; });
  return database;
}
async function recoveryWrite(stores: string[], work: (tx: IDBTransaction) => void) {
  const db = await recoveryDatabase();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(new Error('Local audio recovery could not be saved. Download your recording before leaving.'));
    work(tx);
  });
}
export function saveMeetingRecovery(value: MeetingRecovery) {
  return recoveryWrite(['sessions'], tx => { tx.objectStore('sessions').put(value); });
}
export function saveMeetingRecoveryChunk(meetingId: string, sequence: number, data: Blob) {
  return recoveryWrite(['chunks'], tx => { tx.objectStore('chunks').put({ meetingId, sequence, data }); });
}
export async function listMeetingRecovery(): Promise<MeetingRecovery[]> {
  const db = await recoveryDatabase();
  return new Promise((resolve, reject) => {
    const query = db.transaction('sessions').objectStore('sessions').getAll();
    query.onsuccess = () => resolve(query.result); query.onerror = () => reject(new Error('Local recording recovery could not be read.'));
  });
}
export async function readMeetingRecovery(value: MeetingRecovery): Promise<Blob> {
  const db = await recoveryDatabase();
  return new Promise((resolve, reject) => {
    const query = db.transaction('chunks').objectStore('chunks').index('meetingId').getAll(value.id);
    query.onsuccess = () => resolve(new Blob(query.result.sort((a, b) => a.sequence - b.sequence).map(row => row.data), { type: value.mimeType }));
    query.onerror = () => reject(new Error('The recovered audio could not be read.'));
  });
}
export function deleteMeetingRecovery(id: string) {
  return recoveryWrite(['sessions', 'chunks'], tx => {
    tx.objectStore('sessions').delete(id);
    const query = tx.objectStore('chunks').index('meetingId').openKeyCursor(IDBKeyRange.only(id));
    query.onsuccess = () => { const cursor = query.result; if (cursor) { tx.objectStore('chunks').delete(cursor.primaryKey); cursor.continue(); } };
  });
}
