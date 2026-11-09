'use client';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { MAX_EXPORT_BYTES, MAX_SELECTED_PARTS, parseChatExport, pastedConversation, prepareImportParts, type ChatImportPart, type ChatPreview, type ChatSource } from '@/lib/chat-import';

type Prepared = ChatPreview & { parts: ChatImportPart[] };
export default function ChatImport({ onImported }: { onImported?: () => void }) {
  const [mode, setMode] = useState<'file' | 'paste'>('file');
  const [source, setSource] = useState<ChatSource>('chatgpt');
  const [title, setTitle] = useState(''); const [text, setText] = useState('');
  const [conversations, setConversations] = useState<Prepared[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState(false); const [importing, setImporting] = useState(false);
  const [error, setError] = useState(''); const [progress, setProgress] = useState('');
  const cancel = useRef(false);
  useEffect(() => () => { cancel.current = true; }, []);
  const selectedParts = conversations.reduce((sum, conversation, index) => sum + (selected.has(index) ? conversation.parts.length : 0), 0);
  const allParts = conversations.reduce((sum, conversation) => sum + conversation.parts.length, 0);

  function clearPreview() { setConversations([]); setSelected(new Set()); setWarnings([]); setProgress(''); setError(''); }

  async function preview(values: ChatPreview[], notices: string[]) {
    const prepared: Prepared[] = [];
    for (const value of values) prepared.push({ ...value, parts: await prepareImportParts(value) });
    setConversations(prepared); setWarnings(notices); setSelected(new Set());
  }
  async function loadFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; if (!file) return;
    setBusy(true); setError(''); setProgress(''); setConversations([]); setSelected(new Set()); setWarnings([]);
    try {
      if (!file.name.toLowerCase().endsWith('.json')) throw new Error('Unzip the export first, then choose conversations.json or a numbered conversation JSON file. ZIP and HTML are not supported.');
      if (file.size > MAX_EXPORT_BYTES) throw new Error('This file exceeds 50 MB. Choose a smaller numbered export file or a smaller JSON selection.');
      let parsed: unknown;
      try { parsed = JSON.parse((await file.text()).replace(/^\uFEFF/, '')); } catch { throw new Error('This file is not valid JSON. Choose an extracted conversation export.'); }
      const result = parseChatExport(parsed);
      await preview(result.conversations, result.warnings);
    } catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to read this export.'); }
    finally { setBusy(false); event.target.value = ''; }
  }
  async function previewPaste() {
    setBusy(true); setError(''); setProgress(''); setConversations([]); setSelected(new Set()); setWarnings([]);
    try { await preview([pastedConversation(source, title, text)], []); }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to preview this text.'); }
    finally { setBusy(false); }
  }
  async function importSelected() {
    if (!selectedParts || selectedParts > MAX_SELECTED_PARTS || importing) return;
    const parts = conversations.flatMap((conversation, index) => selected.has(index) ? conversation.parts : []);
    cancel.current = false; setImporting(true); setError('');
    let saved = 0; let skipped = 0; let processed = 0;
    try {
      for (const part of parts) {
        if (cancel.current) break;
        setProgress(`Saving note ${processed + 1} of ${parts.length}… ${saved} saved, ${skipped} already imported.`);
        const response = await fetch('/api/import/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(part) });
        const result = await response.json().catch(() => null);
        if (!response.ok || !['imported', 'skipped'].includes(result?.status)) throw new Error(result?.error || 'Import interrupted. Previously saved notes are safe; retry the same selection to skip duplicates.');
        if (result.status === 'imported') saved++; else skipped++;
        processed++;
      }
      setProgress(`${cancel.current ? 'Stopped after the current note. ' : 'Import finished. '}${saved} notes saved to Inbox; ${skipped} exact repeats skipped.${processed < parts.length ? ` ${parts.length - processed} parts remain. Retry this selection to continue safely.` : ''}`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Import interrupted. Retry safely; exact repeats are skipped.');
      setProgress(`${saved} notes saved, ${skipped} exact repeats skipped before the interruption. Retry the same selection to finish.`);
    } finally { setImporting(false); if (saved > 0) onImported?.(); }
  }

  return <section className="panel chat-import">
    <div className="section-heading"><h2>Bring your AI conversations together</h2></div>
    <p>Import ChatGPT or Claude conversations as readable Inbox notes. Preview and select first. No paid AI, automatic tasks, or deadlines are involved.</p>
    <div className="import-actions"><button type="button" className={`button ${mode === 'file' ? '' : 'secondary'}`} disabled={busy || importing} onClick={() => { if (mode !== 'file') clearPreview(); setMode('file'); }}>Choose an export</button><button type="button" className={`button ${mode === 'paste' ? '' : 'secondary'}`} disabled={busy || importing} onClick={() => { if (mode !== 'paste') clearPreview(); setMode('paste'); }}>Paste a conversation</button></div>
    {mode === 'file' ? <div className="import-input">
      <label>Extracted conversation JSON<input type="file" accept=".json,application/json" disabled={busy || importing} onChange={loadFile}/></label>
      <p className="field-help">Unzip the download on your device, then choose conversations.json or a numbered conversation file (up to 50 MB). The file is parsed on this device; only selected text is uploaded after you confirm.</p>
      <p className="field-help"><a href="https://help.openai.com/en/articles/7260999-exporting-your-chatgpt-history-and-data" target="_blank" rel="noreferrer">ChatGPT: Settings → Data controls → Export data</a><br/><a href="https://support.claude.com/en/articles/9450526-export-your-claude-data" target="_blank" rel="noreferrer">Claude: Settings → Privacy → Export data</a></p>
    </div> : <div className="import-input">
      <label>Source<select value={source} disabled={busy || importing} onChange={event => { setSource(event.target.value as ChatSource); clearPreview(); }}><option value="chatgpt">ChatGPT</option><option value="claude">Claude</option><option value="paste">Other conversation</option></select></label>
      <label>Conversation title<input value={title} maxLength={200} disabled={busy || importing} onChange={event => { setTitle(event.target.value); clearPreview(); }} placeholder="A project idea, a useful plan…"/></label>
      <label>Conversation text<textarea value={text} disabled={busy || importing} onChange={event => { setText(event.target.value); clearPreview(); }} rows={7} placeholder="Paste the conversation, including User and Assistant labels where available."/></label>
      <button type="button" className="button secondary" disabled={busy || importing || !text.trim()} onClick={previewPaste}>Preview this conversation</button>
    </div>}
    {busy && <p role="status">Reading conversations on this device…</p>}
    {error && <p role="alert" className="import-error">{error}</p>}
    {warnings.length > 0 && <details className="import-warning"><summary>{warnings.length} conversation(s) skipped — review details</summary><ul>{warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></details>}
    {conversations.length > 0 && <div className="import-preview">
      <h3>Review before importing</h3>
      <p>{conversations.length} conversations found. {selected.size} selected, creating up to {selectedParts} notes. Long conversations are split into numbered parts without cutting text.</p>
      <p className="field-help">Only user and assistant text is supported. Images, files, attachments and tool output are skipped. Export formats can change; review any warnings and a sample below. At most {MAX_SELECTED_PARTS} note parts can be imported per selection.</p>
      <div className="import-actions"><button type="button" className="button secondary small" disabled={importing || allParts > MAX_SELECTED_PARTS} onClick={() => setSelected(new Set(conversations.map((_, index) => index)))}>Select all</button><button type="button" className="button secondary small" disabled={importing} onClick={() => setSelected(new Set())}>Clear selection</button></div>
      <div className="import-list">{conversations.map((conversation, index) => <div key={index} className="import-conversation">
        <label className="inline-check"><input type="checkbox" checked={selected.has(index)} disabled={importing} onChange={event => setSelected(previous => { const next = new Set(previous); if (event.target.checked) next.add(index); else next.delete(index); return next; })}/><span>{conversation.title}</span></label>
        <p className="field-help">{conversation.source === 'chatgpt' ? 'ChatGPT' : conversation.source === 'claude' ? 'Claude' : 'Pasted text'} · {conversation.messageCount ? `${conversation.messageCount} messages · ` : ''}{conversation.text.length.toLocaleString()} characters · {conversation.parts.length} note{conversation.parts.length === 1 ? '' : 's'}</p>
        {conversation.warnings.length > 0 && <ul className="import-warning">{conversation.warnings.map((warning, warningIndex) => <li key={warningIndex}>{warning}</li>)}</ul>}
        <details><summary>Preview text sample</summary><pre>{conversation.text.slice(0, 3000)}</pre>{conversation.text.length > 3000 && <p className="field-help">Sample shows the first 3,000 characters. The complete supported text will be imported.</p>}</details>
      </div>)}</div>
      {selectedParts > MAX_SELECTED_PARTS && <p role="alert" className="import-error">Select fewer conversations; this selection exceeds {MAX_SELECTED_PARTS} note parts.</p>}
      <div className="import-actions"><button type="button" className="button" disabled={busy || importing || !selectedParts || selectedParts > MAX_SELECTED_PARTS} onClick={importSelected}>Import selected conversations</button>{importing && <button type="button" className="button secondary" onClick={() => { cancel.current = true; }}>Stop after this note</button>}</div>
    </div>}
    {progress && <p role="status" aria-live="polite">{progress}</p>}
    <style jsx>{`
      .chat-import { padding: 24px; } .chat-import > p { line-height: 1.6; }
      .import-actions { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; }
      .import-input { display: grid; gap: 14px; margin: 18px 0; }
      .import-input label { display: grid; gap: 7px; } .import-input textarea { resize: vertical; min-height: 140px; }
      .import-input a { color: var(--ash-accent); text-decoration: underline; }
      .import-list { max-height: 520px; overflow: auto; border: 1px solid var(--ash-border); border-radius: 12px; }
      .import-conversation { padding: 16px; border-bottom: 1px solid var(--ash-border); }
      .import-conversation:last-child { border-bottom: 0; }
      .import-conversation .inline-check { align-items: flex-start; overflow-wrap: anywhere; }
      .import-conversation summary, .import-warning summary { cursor: pointer; }
      .import-conversation pre { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: 13px; padding: 12px; background: var(--ash-inset); }
      .import-warning { color: var(--ash-warning); font-size: 13px; line-height: 1.5; }
      .import-error { color: var(--ash-danger); } .import-preview { margin-top: 24px; }
      @media (max-width: 600px) { .chat-import { padding: 18px; } .import-actions .button { flex: 1 1 auto; } }
    `}</style>
  </section>;
}
