'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Download, FileAudio, LoaderCircle, Mic, RefreshCw, Square, Trash2 } from 'lucide-react';
import type { AshMeeting, AshMeetingList } from '@/lib/ash-meeting-types';
import { request } from '@/lib/daybook-request';
import { MeetingAudioBuffer, MEETING_AUDIO_MAX_BYTES, MEETING_AUDIO_MAX_SECONDS, MEETING_AUDIO_PART_BYTES,
  saveMeetingRecovery, saveMeetingRecoveryChunk, listMeetingRecovery, readMeetingRecovery, deleteMeetingRecovery,
  meetingImportMime, meetingDownloadBlob, meetingDownloadFilename, prepareMeetingRecoveryAudio,
  type MeetingRecovery } from '@/lib/ash-meeting-recorder';
import './ash-meetings.css';

type Phase = 'idle' | 'starting' | 'recording' | 'saving' | 'recover' | 'importing';
type Capture = {
  id: string; title: string; streams: MediaStream[]; context: AudioContext | null; recorder: MediaRecorder | null;
  buffer: MeetingAudioBuffer | null; startedAt: number; duration: number; cancelled: boolean; stopping: boolean;
  importFile?: File; importOffset?: number;
};
const clockText = (seconds: number) => `${Math.floor(seconds / 60).toString().padStart(2, '0')}:${Math.floor(seconds % 60).toString().padStart(2, '0')}`;
const statusText: Record<AshMeeting['status'], string> = { recording: 'Audio session open', queued: 'Waiting to transcribe', transcribing: 'Transcribing', summarizing: 'Writing notes', ready: 'Ready to review', failed: 'Needs attention' };
function cleanup(capture: Capture) {
  capture.streams.forEach(stream => stream.getTracks().forEach(track => track.stop()));
  if (capture.context && capture.context.state !== 'closed') void capture.context.close().catch(() => {});
}
function downloadAudio(blob: Blob, title: string) {
  const link = document.createElement('a'), url = URL.createObjectURL(blob);
  link.href = url; link.download = meetingDownloadFilename(title, blob.type);
  document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
const endpoint = (id: string) => `/api/meetings/${encodeURIComponent(id)}`;

export default function AshMeetings({ timezone, onReveal }: { timezone: string; onReveal: () => void }) {
  const [data, setData] = useState<AshMeetingList | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AshMeeting | null>(null);
  const [title, setTitle] = useState('');
  const [microphone, setMicrophone] = useState(true);
  const [phase, setPhase] = useState<Phase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [recoveries, setRecoveries] = useState<MeetingRecovery[]>([]);
  const [preparedRecovery, setPreparedRecovery] = useState<{ id: string; blob: Blob } | null>(null);
  const [preparingRecovery, setPreparingRecovery] = useState<string | null>(null);
  const [, redraw] = useState(0);
  const active = useRef<Capture | null>(null);
  const alive = useRef(false);
  const stopRef = useRef<(reason?: string) => void>(() => {});
  const input = useRef<HTMLInputElement>(null);
  const detailSequence = useRef(0);
  const listSequence = useRef(0);
  const recoverySequence = useRef(0);
  const refreshRecovery = useCallback(async () => {
    try { const values = await listMeetingRecovery(); if (alive.current) { setRecoveries(values); setPreparedRecovery(current => current && !values.some(value => value.id === current.id) ? null : current); } }
    catch { /* Capture reports an actionable error if durable recovery cannot start. */ }
  }, []);
  const refresh = useCallback(async () => {
    const sequence = ++listSequence.current;
    try { const value = await request<AshMeetingList>('/api/meetings'); if (alive.current && sequence === listSequence.current) setData(value); }
    catch (failure) { if (alive.current && sequence === listSequence.current) setError(failure instanceof Error ? failure.message : 'Meetings could not be loaded.'); }
  }, []);
  const openMeeting = useCallback(async (id: string) => {
    const sequence = ++detailSequence.current;
    setSelectedId(id);
    try { const value = await request<AshMeeting>(endpoint(id)); if (alive.current && sequence === detailSequence.current) setDetail(value); }
    catch (failure) { if (alive.current && sequence === detailSequence.current) setError(failure instanceof Error ? failure.message : 'This meeting could not be loaded.'); }
  }, []);
  useEffect(() => {
    alive.current = true; void refresh(); void refreshRecovery();
    const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void refresh(); }, 5000);
    return () => {
      alive.current = false; ++listSequence.current; ++detailSequence.current; ++recoverySequence.current; clearInterval(timer);
      const capture = active.current;
      if (capture) {
        capture.cancelled = true;
        if (capture.recorder && capture.recorder.state !== 'inactive') capture.recorder.stop();
        cleanup(capture);
        void capture.buffer?.preserveRemaining().catch(() => {});
      }
    };
  }, [refresh, refreshRecovery]);
  useEffect(() => {
    if (!selectedId) return;
    const updated = data?.meetings.find(value => value.id === selectedId);
    if (updated && (!detail || detail.id !== selectedId || Date.parse(updated.updatedAt) > Date.parse(detail.updatedAt))) void openMeeting(selectedId);
  }, [data, selectedId, detail, openMeeting]);
  useEffect(() => {
    if (phase === 'idle') return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [phase]);
  useEffect(() => {
    if (phase !== 'recording') return;
    const captureStartedAt = active.current?.startedAt ?? Date.now();
    const limit = MEETING_AUDIO_MAX_SECONDS - 5;
    const stopAtLimit = () => stopRef.current('The two-hour limit was reached. Capture stopped; finishing the saved audio.');
    const deadline = setTimeout(stopAtLimit, Math.max(0, limit * 1000 - (Date.now() - captureStartedAt)));
    const timer = setInterval(() => {
      const capture = active.current; if (!capture) return;
      const seconds = (Date.now() - capture.startedAt) / 1000; setElapsed(seconds);
      if (seconds >= limit) stopAtLimit();
    }, 1000);
    return () => { clearInterval(timer); clearTimeout(deadline); };
  }, [phase]);

  function requireCurrent(capture: Capture) {
    if (capture.cancelled || !alive.current || active.current !== capture) { cleanup(capture); throw new DOMException('Cancelled', 'AbortError'); }
  }
  function saveAudio(blob: Blob, recordingTitle: string, sourceFilename?: string) {
    try {
      // No await here: the desktop allowlist requires this exact Save click's
      // user gesture. Normalization retains the original captured bytes.
      downloadAudio(meetingDownloadBlob(blob, sourceFilename), recordingTitle);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'The audio download could not be prepared.'); }
  }
  async function prepareRecoveryDownload(value: MeetingRecovery) {
    const sequence = ++recoverySequence.current;
    setPreparedRecovery(null); setPreparingRecovery(value.id); setError('');
    try {
      const blob = await prepareMeetingRecoveryAudio(await readMeetingRecovery(value));
      if (alive.current && sequence === recoverySequence.current) setPreparedRecovery({ id: value.id, blob });
    } catch (failure) {
      if (alive.current && sequence === recoverySequence.current) setError(failure instanceof Error ? failure.message : 'The recovered audio could not be prepared.');
    } finally { if (alive.current && sequence === recoverySequence.current) setPreparingRecovery(null); }
  }
  function watchAudioSource(capture: Capture, stream: MediaStream) {
    const tracks = stream.getAudioTracks();
    if (!tracks.length || tracks.some(track => track.readyState !== 'live')) throw new Error('The selected audio source has stopped. Choose it again to start recording.');
    tracks.forEach(track => track.addEventListener('ended', () => {
      if (!capture.stopping && !capture.cancelled && active.current === capture)
        stopRef.current('An audio source stopped. Saving any audio captured so far.');
    }, { once: true }));
  }
  function makeBuffer(capture: Capture) {
    return new MeetingAudioBuffer({
      backup: (sequence, blob) => saveMeetingRecoveryChunk(capture.id, sequence, blob),
      upload: (sequence, blob) => { requireCurrent(capture); return request(`${endpoint(capture.id)}/audio?sequence=${sequence}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob }); },
      changed: () => { if (alive.current) redraw(value => value + 1); },
      stopCapture: reason => { if (alive.current && active.current === capture && capture.recorder) stopRef.current(reason); },
    });
  }
  async function finish(capture: Capture, retry = false) {
    const buffer = capture.buffer;
    if (!buffer) return;
    try {
      await buffer.preserveRemaining();
      if (capture.cancelled) return;
      if (retry) await buffer.retry(); else await buffer.drain();
      requireCurrent(capture);
      const meeting = await request<AshMeeting>(endpoint(capture.id), { method: 'POST', body: JSON.stringify({ action: 'finish', chunks: buffer.chunks.length, durationSeconds: Math.round(capture.duration) }) });
      requireCurrent(capture);
      // Do not delete the browser copy until the server confirms finalization.
      try { await deleteMeetingRecovery(capture.id); } catch { /* A redundant recovery copy is safer than losing audio. */ }
      active.current = null; setPhase('idle'); setDetail(meeting); setSelectedId(meeting.id);
      setNotice(meeting.status === 'failed' ? 'Audio saved. Processing needs attention below.' : 'Audio saved. The transcript and meeting notes will appear here.');
      void refresh(); void refreshRecovery();
    } catch (failure) {
      if (!alive.current || capture.cancelled) return;
      setError(failure instanceof Error ? failure.message : 'The recording could not be saved.'); setPhase('recover');
      void refresh(); void refreshRecovery();
    }
  }
  function stop(reason?: string) {
    const capture = active.current; if (!capture) return;
    if (reason) setNotice(reason);
    if (capture.stopping) return;
    capture.stopping = true;
    if (!capture.recorder) {
      capture.cancelled = true; cleanup(capture); active.current = null; setPhase('idle'); void refreshRecovery(); return;
    }
    capture.duration = Math.min(MEETING_AUDIO_MAX_SECONDS, (Date.now() - capture.startedAt) / 1000);
    setPhase('saving');
    if (capture.recorder.state !== 'inactive') capture.recorder.stop();
    cleanup(capture);
  }
  stopRef.current = stop;

  async function startRecording() {
    if (active.current || !data?.available) return;
    setError(''); setNotice(''); setElapsed(0);
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
      setError('Audio recording is unavailable in this browser. Use the ASH desktop app or import an audio file.'); return;
    }
    const capture: Capture = { id: crypto.randomUUID(), title: title.trim() || 'Meeting', streams: [], context: null, recorder: null, buffer: null, startedAt: 0, duration: 0, cancelled: false, stopping: false };
    active.current = capture; setPhase('starting');
    try {
      // Build the mixer before requesting a stream so a synchronous mixer failure
      // cannot leave an unresolved capture request with unowned tracks.
      capture.context = new AudioContext();
      let resumeFailed = false;
      const resumed = capture.context.resume().catch(() => { resumeFailed = true; });
      // Still before any await: preserve the Record click's actual user activation.
      const displayRequest = navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const display = await displayRequest; capture.streams.push(display); requireCurrent(capture);
      const audioTracks = display.getAudioTracks();
      display.getVideoTracks().forEach(track => track.stop());
      if (!audioTracks.length) throw new Error('No meeting audio was shared. Choose a source with audio sharing enabled, or import an audio recording.');
      watchAudioSource(capture, display);
      const sources = [new MediaStream(audioTracks)];
      if (microphone) {
        const mic = await navigator.mediaDevices.getUserMedia({ video: false, audio: true });
        capture.streams.push(mic); requireCurrent(capture);
        if (!mic.getAudioTracks().length) throw new Error('The microphone did not provide audio. Try again with your microphone turned off.');
        watchAudioSource(capture, mic);
        sources.push(mic);
      }
      await resumed; requireCurrent(capture);
      if (resumeFailed || capture.context.state !== 'running') throw new Error('The audio mixer could not start. Try recording again.');
      if (sources.some(source => source.getAudioTracks().some(track => track.readyState !== 'live'))) throw new Error('An audio source stopped before recording began. Please try again.');
      const destination = capture.context.createMediaStreamDestination(); capture.streams.push(destination.stream);
      sources.forEach(source => capture.context!.createMediaStreamSource(source).connect(destination));
      // Never connect to context.destination: playback would echo into the call.
      const recorder = new MediaRecorder(destination.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96000 });
      await saveMeetingRecovery({ id: capture.id, title: capture.title, mimeType: recorder.mimeType, createdAt: new Date().toISOString() });
      requireCurrent(capture);
      await request<AshMeeting>('/api/meetings', { method: 'POST', body: JSON.stringify({ id: capture.id, title: capture.title, systemAudio: true, microphone }) });
      requireCurrent(capture);
      capture.buffer = makeBuffer(capture); capture.recorder = recorder;
      recorder.ondataavailable = event => { capture.buffer!.add(event.data); };
      recorder.onstop = () => {
        if (!capture.stopping) { capture.stopping = true; capture.duration = Math.min(MEETING_AUDIO_MAX_SECONDS, (Date.now() - capture.startedAt) / 1000); }
        if (alive.current && active.current === capture && !capture.cancelled) setPhase('saving');
        cleanup(capture); void finish(capture);
      };
      recorder.onerror = () => stopRef.current('The audio recorder stopped unexpectedly. Saving the audio captured so far.');
      if (sources.some(source => source.getAudioTracks().some(track => track.readyState !== 'live'))) throw new Error('An audio source stopped before recording began. Please try again.');
      capture.startedAt = Date.now(); recorder.start(10_000); setPhase('recording');
    } catch (failure) {
      cleanup(capture);
      if (!alive.current || active.current !== capture) return;
      active.current = null;
      setPhase('idle');
      if (!capture.cancelled) setError(failure instanceof DOMException && failure.name === 'NotAllowedError'
        ? 'Audio sharing was cancelled or denied. Nothing was recorded.'
        : failure instanceof Error && !(failure instanceof DOMException) ? failure.message : 'Audio capture could not start. Check the selected audio source and microphone permissions.');
      void refreshRecovery();
    }
  }
  async function importAudio(file: File | undefined) {
    if (!file || active.current || !data?.available) return;
    setError(''); setNotice('');
    if (!file.size || file.size > MEETING_AUDIO_MAX_BYTES) { setError('Choose a non-empty WebM or WAV audio file up to 128 MB and two hours.'); return; }
    if (!/\.(webm|wav)$/i.test(file.name)) { setError('Choose a WebM or WAV audio recording. Other formats are not supported yet.'); return; }
    file = new File([file], file.name, { type: meetingImportMime(file.name), lastModified: file.lastModified });
    // Browsers sometimes label audio-only WebM as video/webm. The decoder checks
    // actual streams and rejects video, rather than trusting the supplied MIME.
    const capture: Capture = { id: crypto.randomUUID(), title: title.trim() || file.name.replace(/\.[^.]+$/, '').slice(0, 200) || 'Imported meeting', streams: [], context: null, recorder: null, buffer: null, startedAt: 0, duration: 0, cancelled: false, stopping: false, importFile: file, importOffset: 0 };
    active.current = capture; setPhase('importing');
    try {
      await saveMeetingRecovery({ id: capture.id, title: capture.title, mimeType: file.type || 'audio/webm', createdAt: new Date().toISOString() }); requireCurrent(capture);
      await request<AshMeeting>('/api/meetings', { method: 'POST', body: JSON.stringify({ id: capture.id, title: capture.title, systemAudio: false, microphone: false }) }); requireCurrent(capture);
      capture.buffer = makeBuffer(capture);
      await continueImport(capture);
    } catch (failure) {
      if (!alive.current || capture.cancelled) return;
      setError(failure instanceof Error ? failure.message : 'The audio could not be imported.');
      setPhase('recover'); void refresh(); void refreshRecovery();
    }
  }
  async function continueImport(capture: Capture) {
    if (!capture.importFile || !capture.buffer) return;
    const file = capture.importFile, buffer = capture.buffer;
    setError(''); setPhase('importing');
    try {
      if (buffer.error) await buffer.retry();
      while ((capture.importOffset ?? 0) < file.size) {
        requireCurrent(capture);
        const offset = capture.importOffset ?? 0;
        buffer.add(file.slice(offset, offset + MEETING_AUDIO_PART_BYTES, file.type));
        capture.importOffset = offset + MEETING_AUDIO_PART_BYTES;
        await buffer.drain();
      }
      requireCurrent(capture); setPhase('saving'); await finish(capture);
    } catch (failure) {
      if (!alive.current || capture.cancelled) return;
      setError(failure instanceof Error ? failure.message : 'The audio could not be imported.'); setPhase('recover'); void refreshRecovery();
    }
  }
  async function action(meeting: AshMeeting, value: Record<string, unknown>) {
    setBusy(true); setError('');
    try { const updated = await request<AshMeeting>(endpoint(meeting.id), { method: 'POST', body: JSON.stringify(value) }); setDetail(updated); void refresh(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The meeting could not be updated.'); }
    finally { setBusy(false); }
  }
  async function keepRecoveryAndClose(capture: Capture) {
    setBusy(true);
    try {
      // A full disk may leave the only copy in memory. Do not turn "keep" into
      // silent data loss by dropping that buffer before its backup is committed.
      await capture.buffer?.preserveRemaining();
      capture.cancelled = true;
      if (active.current === capture) { active.current = null; setPhase('idle'); }
      void refreshRecovery();
    } catch { setError('The recovery copy could not be saved locally. Download your captured audio and keep this page open until local storage is available.'); }
    finally { setBusy(false); }
  }
  async function remove(meeting: AshMeeting) {
    if (!window.confirm(`Delete “${meeting.title}”, including its audio, transcript and notes?`)) return;
    setBusy(true); setError('');
    try { await request(endpoint(meeting.id), { method: 'DELETE' }); await deleteMeetingRecovery(meeting.id); ++detailSequence.current; setDetail(null); setSelectedId(null); void refresh(); void refreshRecovery(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The meeting could not be deleted.'); }
    finally { setBusy(false); }
  }
  const capture = active.current;
  const running = phase !== 'idle';
  const shown = detail?.id === selectedId ? detail : null;
  return <div className="ash-meetings">
    <header className="meeting-heading"><div><p className="home-eyebrow">A useful record of the conversation</p><h2>Meetings</h2><p>Record the audio, then review the transcript, decisions and next steps.</p></div><button type="button" className="meeting-icon-button" aria-label="Refresh meetings" onClick={() => void refresh()}><RefreshCw size={19} /></button></header>
    {error && <div className="meeting-error" role="alert">{error}</div>}
    {notice && <p className="meeting-notice" role="status">{notice}</p>}
    {data && !data.available ? <div className="meeting-card"><h3>Meetings are unavailable here</h3><p>{data.reason || 'Open your local ASH desktop workspace to record and save meeting audio.'}</p></div> : <section className="meeting-card meeting-capture" aria-label="New meeting recording">
      <label className="meeting-title">Meeting title<input value={title} maxLength={200} disabled={running} onChange={event => setTitle(event.target.value)} placeholder="For example, Workplay follow-up" /></label>
      <div className="meeting-capture-options"><label><input type="checkbox" checked={microphone} disabled={running} onChange={event => setMicrophone(event.target.checked)} /><Mic size={17} />Include my microphone</label></div>
      <p className="meeting-help">Click Record and confirm to capture all computer sound, including the meeting, notifications and other playing audio. Your microphone is included if selected. No screen video is saved.</p>
      {!data?.transcriptionReady && data?.available && <p className="meeting-help">{data.reason || 'Audio can be saved now. Transcription is not configured yet; you can retry processing after setup.'}</p>}
      <div className="meeting-actions"><button type="button" className="meeting-primary" disabled={running || !data?.available} onClick={() => void startRecording()}><span className="meeting-record-dot" />Record meeting</button><button type="button" disabled={running || !data?.available} onClick={() => input.current?.click()}><FileAudio size={18} />Import WebM / WAV</button><span className="meeting-help">Audio only · up to 2 hours / 128 MB</span></div>
      <input ref={input} type="file" hidden accept="audio/webm,audio/wav,audio/x-wav,.webm,.wav" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; void importAudio(file); }} />
    </section>}
    {phase === 'recover' && capture && <section className="meeting-card meeting-recovery"><h3>The recording needs attention</h3><p>Keep this page open until you save or download the recovery copy. Your saved chunks have been kept.</p><div className="meeting-actions">{capture.buffer && <><button disabled={busy} onClick={() => { setError(''); if (capture.importFile) void continueImport(capture); else { setPhase('saving'); void finish(capture, true); } }}>{capture.importFile ? 'Retry import' : 'Retry saving'}</button><button onClick={() => saveAudio(capture.importFile || capture.buffer!.blob(), capture.title, capture.importFile?.name)}><Download size={17} />Download captured audio</button></>}<button disabled={busy} onClick={() => void keepRecoveryAndClose(capture)}>Keep recovery and close</button></div></section>}
    {recoveries.filter(value => value.id !== capture?.id).map(value => <section key={value.id} className="meeting-card meeting-recovery"><h3>Recovered audio: {value.title}</h3><p>A local recovery copy remains from an interrupted recording. Prepare the download, save the audio, then use Import WebM / WAV to process it.</p><div className="meeting-actions">{preparedRecovery?.id === value.id ? <button onClick={() => saveAudio(preparedRecovery.blob, value.title)}><Download size={17} />Save recovered audio</button> : <button disabled={preparingRecovery !== null} onClick={() => void prepareRecoveryDownload(value)}>{preparingRecovery === value.id ? <LoaderCircle size={17} className="spin" /> : <Download size={17} />}{preparingRecovery === value.id ? 'Preparing audio…' : 'Prepare recovery download'}</button>}<button disabled={preparingRecovery === value.id} onClick={() => { if (window.confirm('Discard this local recovery copy? This cannot be undone.')) void deleteMeetingRecovery(value.id).then(refreshRecovery).catch(failure => setError(failure.message)); }}>Discard recovery</button></div></section>)}
    <div className="meeting-library"><section className="meeting-list" aria-label="Saved meetings"><h3>Saved meetings <span>{data?.meetings.length ?? 0}</span></h3>{!data ? <p className="meeting-help">Loading meetings…</p> : !data.meetings.length ? <p className="meeting-empty">Your meeting recordings and notes will appear here.</p> : data.meetings.map(meeting => <button key={meeting.id} type="button" aria-pressed={selectedId === meeting.id} onClick={() => void openMeeting(meeting.id)}><strong>{meeting.title}</strong><span>{new Intl.DateTimeFormat('en-US', { timeZone: timezone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(meeting.createdAt))}</span><small className={`meeting-status meeting-status-${meeting.status}`}>{statusText[meeting.status]}</small></button>)}</section>
      <section className="meeting-detail" aria-label="Meeting details">{selectedId && !shown ? <p>Opening meeting…</p> : !shown ? <div className="meeting-empty"><FileAudio size={30} /><h3>Return to the useful details</h3><p>Choose a meeting to read what was said and what comes next.</p></div> : <>
        <div className="meeting-detail-heading"><div><h3>{shown.title}</h3><p>{statusText[shown.status]}{shown.durationSeconds != null && ` · ${clockText(shown.durationSeconds)}`}</p></div>{(shown.status === 'ready' || shown.status === 'failed') && <button className="meeting-icon-button" disabled={busy || active.current?.id === shown.id} aria-label={`Delete ${shown.title}`} onClick={() => void remove(shown)}><Trash2 size={18} /></button>}</div>
        {shown.error && <p className="meeting-error" role="status">{shown.error}</p>}
        {shown.status === 'failed' && <button className="meeting-secondary" disabled={busy || running} onClick={() => void action(shown, { action: 'retry' })}><RefreshCw size={16} />Retry processing saved audio</button>}
        {shown.status === 'recording' && active.current?.id !== shown.id && <p className="meeting-help">This audio session was not finalized. Any available browser recovery copy is listed above; recording is not active here.</p>}
        {(['queued', 'transcribing', 'summarizing'] as string[]).includes(shown.status) && <p className="meeting-processing" role="status"><LoaderCircle size={18} className="spin" />Your saved audio is being processed. You can leave this tab.</p>}
        {shown.summary && <section><h4>Summary</h4><p className="meeting-summary">{shown.summary}</p></section>}
        {shown.decisions.length > 0 && <section><h4>Decisions</h4><ul className="meeting-decisions">{shown.decisions.map((decision, index) => <li key={index}>{decision}</li>)}</ul></section>}
        {shown.steps.length > 0 && <section><h4>Next steps</h4><p className="meeting-help">Suggested from the conversation. Review the order and owners. Nothing has been sent or scheduled.</p><ol className="meeting-steps">{shown.steps.map(step => <li key={step.id} className={step.done ? 'is-done' : ''}><label><input type="checkbox" checked={step.done} disabled={busy} onChange={event => void action(shown, { action: 'step', stepId: step.id, done: event.target.checked })} /><span><strong>{step.title}</strong>{(step.owner || step.dueDate) && <small>{[step.owner, step.dueDate].filter(Boolean).join(' · ')}</small>}</span>{step.done && <Check size={17} />}</label>{step.dependsOn && <p className="meeting-dependency">After: {shown.steps.find(value => value.id === step.dependsOn)?.title || step.dependsOn}</p>}{step.evidence && <details><summary>Conversation evidence</summary><p>{step.evidence}</p></details>}</li>)}</ol></section>}
        {shown.transcript.length > 0 && <section><h4>Transcript</h4><p className="meeting-help">Automatic transcription can make mistakes. Check important names, dates and commitments.</p><ol className="meeting-transcript">{shown.transcript.map((segment, index) => <li key={index}><span>{clockText(segment.start)}–{clockText(segment.end)}</span><p>{segment.text}</p></li>)}</ol></section>}
      </>}</section></div>
    {running && typeof document !== 'undefined' && createPortal(<div className={`ash-meeting-live ash-meeting-live-${phase}`} role="region" aria-label="Active meeting recording"><span className={phase === 'recording' ? 'meeting-record-dot' : ''}>{phase !== 'recording' && <LoaderCircle size={18} className={phase === 'recover' ? '' : 'spin'} />}</span><div><strong>{phase === 'recording' ? `REC · ${clockText(elapsed)}` : phase === 'starting' ? 'Confirming computer audio' : phase === 'recover' ? 'Recording needs attention' : phase === 'importing' ? 'Importing audio' : 'Saving audio…'}</strong><span>{capture?.title}{capture?.buffer && ` · ${(capture.buffer.uploadedBytes / 1024 / 1024).toFixed(1)} MB saved`}</span></div><button onClick={onReveal}>Open meeting</button>{(phase === 'recording' || phase === 'starting' || phase === 'importing') && <button className="meeting-stop" onClick={() => stop()}><Square size={15} fill="currentColor" />{phase === 'recording' ? 'Stop' : 'Cancel'}</button>}</div>, document.body)}
  </div>;
}
