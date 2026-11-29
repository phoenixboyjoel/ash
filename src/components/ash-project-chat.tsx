'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowDown, LoaderCircle, MessageCircle, RefreshCw, Send, Square } from 'lucide-react';
import { ashChatDraftKey, readAshChatDraft, writeAshChatDraft } from '@/lib/ash-chat-draft';
import { mergeAshActivity, safeAshQuestionUrl, type AshChatActivity, type AshChatAnswers, type AshChatQuestion } from '@/lib/ash-chat-events';
import { createAshWorkspaceChangeObserver, notifyAshWorkspaceChanged } from '@/lib/ash-workspace-refresh';
import './ash-project-chat.css';
import { WorkerVerdicts } from './ash-scorecard';

type ChatMessage = {
  id: string;
  requestId?: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
  status?: 'completed' | 'failed' | 'interrupted' | 'running';
  error?: string;
  activity?: AshChatActivity[];
};
type ChatState = {
  connection: { available: boolean; reason?: string; model?: string; plan?: string; runtime?: 'mac-ollama' | 'codex' };
  conversation: { messages: ChatMessage[]; activeRequestId: string | null; historyTruncated?: boolean; question?: AshChatQuestion | null };
  context: { generatedAt: string; linkedCount: number };
};
type Submission = { message: string; requestId: string };
type StreamEvent =
  | { type: 'started'; requestId: string }
  | { type: 'delta'; text: string }
  | { type: 'activity'; activity: AshChatActivity }
  | { type: 'question'; question: AshChatQuestion }
  | { type: 'question_resolved'; questionId: string }
  | { type: 'done'; message: ChatMessage }
  | { type: 'error'; message: string };

const MAX_MESSAGE = 6_000;
// A terminal event includes the bounded saved activity as well as the 64k reply.
const MAX_STREAM_BUFFER = 512_000;

function messageTime(value: string) {
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(date) : '';
}

async function responseError(response: Response) {
  if (response.status === 401) return 'Please sign in to Daybook again, then return to this project.';
  const data = await response.json().catch(() => null);
  return typeof data?.error === 'string' ? data.error.slice(0, 800) : 'ASHY could not connect. Your message has not been sent again.';
}

function AshQuestionCard({ question, onAnswer }: { question: AshChatQuestion; onAnswer: (answer: AshChatAnswers) => Promise<void> }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const externalUrl = safeAshQuestionUrl(question.url);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (saving) return;
    setSaving(true); setError('');
    try {
      await onAnswer({ answers: Object.fromEntries(question.questions.map(item => [item.id, { answers: [answers[item.id] ?? ''] }])) });
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Your answer was not confirmed. Check the saved chat.'); setSaving(false); }
  }
  return <form className="ash-chat-question" onSubmit={submit} aria-label="Answer ASHY">
    <strong>{question.title || 'ASHY needs your input'}</strong>
    {externalUrl && <p><a href={externalUrl} target="_blank" rel="noopener noreferrer">Open the requested connection page</a></p>}
    {question.questions.map(item => <fieldset key={item.id} disabled={saving}>
      <legend>{item.header || 'Your answer'}</legend><p>{item.question}</p>
      {!!item.options?.length && <div className="ash-question-options">{item.options.map(option => <button key={option.label} type="button" className={answers[item.id] === option.label ? 'selected' : ''}
        aria-pressed={answers[item.id] === option.label} onClick={() => setAnswers(value => ({ ...value, [item.id]: option.label }))}><strong>{option.label}</strong>{option.description && <span>{option.description}</span>}</button>)}</div>}
      <label>{item.isSecret ? 'Private answer (not saved in chat)' : item.options?.length ? 'Your choice or another answer' : 'Your answer'}<input type={item.isSecret ? 'password' : 'text'} autoComplete="off" value={answers[item.id] ?? ''} maxLength={8000}
        onChange={event => setAnswers(value => ({ ...value, [item.id]: event.target.value }))} required /></label>
    </fieldset>)}
    {error && <p role="alert">{error}</p>}
    <button className="button small" disabled={saving || question.questions.some(item => !answers[item.id]?.trim())}>{saving ? 'Sending answer…' : 'Continue'}</button>
  </form>;
}

export type AshProjectChatProps = {
  projectId: string; projectTitle: string; linkedCount: number; source?: 'local' | 'daybook';
  sourceOrigin?: string | null; scope?: 'home' | 'project';
};

export default function AshProjectChat(props: AshProjectChatProps) {
  // A changed context gets fresh transport and transcript state. Drafts have their own exact-scope key.
  return <AshConversation key={JSON.stringify([props.source ?? 'local', props.sourceOrigin ?? null, props.scope ?? 'project', props.projectId])} {...props} />;
}

function AshConversation({ projectId, projectTitle, linkedCount, source = 'local', sourceOrigin, scope = 'project' }: AshProjectChatProps) {
  const endpoint = scope === 'home' ? '/api/daybook/home/ash' : `/api/${source === 'daybook' ? 'daybook/' : ''}projects/${encodeURIComponent(projectId)}/ash`;
  const getEndpoint = sourceOrigin ? `${endpoint}?${new URLSearchParams({ sourceOrigin })}` : endpoint;
  const draftKey = sourceOrigin || source === 'local' ? ashChatDraftKey(sourceOrigin ?? 'local', scope, projectId) : null;
  const [connection, setConnection] = useState<ChatState['connection'] | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [historyTruncated, setHistoryTruncated] = useState(false);
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Submission | null>(null);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [announcement, setAnnouncement] = useState('Loading your project chat.');
  const [hasNewReply, setHasNewReply] = useState(false);
  const [draftWarning, setDraftWarning] = useState('');
  const [question, setQuestion] = useState<AshChatQuestion | null>(null);
  const alive = useRef(false);
  const generation = useRef(0);
  const loadSequence = useRef(0);
  const getController = useRef<AbortController | null>(null);
  const sendController = useRef<AbortController | null>(null);
  const cancelController = useRef<AbortController | null>(null);
  const sendingRef = useRef(false);
  const pendingRef = useRef<Submission | null>(null);
  const draftRef = useRef('');
  const transcript = useRef<HTMLDivElement>(null);
  const followReply = useRef(true);
  const observeWorkspaceChanges = useRef(createAshWorkspaceChangeObserver());
  const busy = sending || activeRequestId !== null;

  useEffect(() => {
    if (loading) return;
    if (observeWorkspaceChanges.current(messages)) {
      const origin = sourceOrigin ?? (source === 'local' ? 'local' : null);
      if (origin) notifyAshWorkspaceChanged(origin);
    }
  }, [messages, sourceOrigin, source, loading]);

  const saveDraft = useCallback((text: string, receipt: Submission | null) => {
    if (!draftKey) return true;
    let saved = false;
    try { saved = writeAshChatDraft(draftKey, { version: 1, draft: text, pending: receipt }, window.localStorage); } catch { /* Storage access itself can be refused. */ }
    setDraftWarning(saved ? '' : 'This app could not save your draft on this device. Keep this view open until storage is available.');
    return saved;
  }, [draftKey]);

  function changeDraft(value: string) {
    draftRef.current = value;
    setDraft(value);
    saveDraft(value, pendingRef.current);
  }

  useEffect(() => {
    if (!draftKey) return;
    try {
      const saved = readAshChatDraft(draftKey, window.localStorage);
      draftRef.current = saved.draft;
      pendingRef.current = saved.pending;
      setDraft(saved.draft);
      setPending(saved.pending);
    } catch { setDraftWarning('Draft storage is unavailable on this device. Keep this view open while writing.'); }
  }, [draftKey]);

  const loadConversation = useCallback(async (quiet = false) => {
    const currentGeneration = generation.current;
    const sequence = ++loadSequence.current;
    getController.current?.abort();
    const controller = new AbortController();
    getController.current = controller;
    if (!quiet) setLoading(true);
    try {
      const response = await fetch(getEndpoint, { cache: 'no-store', signal: controller.signal });
      if (!response.ok) throw new Error(await responseError(response));
      const data = await response.json() as ChatState;
      if (!data.connection || !data.conversation || !Array.isArray(data.conversation.messages)) throw new Error('The saved chat could not be read. Please check the connection again.');
      if (!alive.current || currentGeneration !== generation.current || sequence !== loadSequence.current) return;
      setConnection(data.connection);
      setMessages(data.conversation.messages);
      setHistoryTruncated(!!data.conversation.historyTruncated);
      setActiveRequestId(data.conversation.activeRequestId);
      setQuestion(data.conversation.activeRequestId ? data.conversation.question ?? null : null);
      if (!data.conversation.activeRequestId) setStopping(false);
      const unconfirmed = pendingRef.current;
      if (unconfirmed && data.conversation.messages.some(message => message.role === 'user' && message.requestId === unconfirmed.requestId)) {
        pendingRef.current = null;
        setPending(null);
        if (draftRef.current.trim() === unconfirmed.message) draftRef.current = '';
        setDraft(draftRef.current);
        saveDraft(draftRef.current, null);
      }
      if (!quiet) {
        setError('');
        setAnnouncement(data.conversation.activeRequestId ? 'ASHY is working on your last message.' : data.connection.available ? 'Your project chat is ready.' : 'ASHY needs a connection.');
      } else if (!data.conversation.activeRequestId) {
        const latestReply = data.conversation.messages.findLast(message => message.role === 'assistant');
        if (latestReply?.status === 'completed') setAnnouncement('ASHY has replied.');
        else if (latestReply?.status === 'interrupted') setAnnouncement('ASHY stopped. Any partial reply is saved.');
        else if (latestReply?.status === 'failed') setAnnouncement('ASHY’s reply needs checking.');
      }
    } catch (cause) {
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current || sequence !== loadSequence.current) return;
      setError(cause instanceof Error ? cause.message : 'The saved chat could not be loaded.');
    } finally {
      if (alive.current && currentGeneration === generation.current && sequence === loadSequence.current) setLoading(false);
    }
  }, [getEndpoint, saveDraft]);

  useEffect(() => {
    alive.current = true;
    ++generation.current;
    void loadConversation();
    return () => {
      alive.current = false;
      ++generation.current;
      getController.current?.abort();
      sendController.current?.abort();
      cancelController.current?.abort();
      // Closing a view only disconnects this browser; the server keeps the accepted turn.
    };
  }, [loadConversation]);

  useEffect(() => {
    if (!activeRequestId || sending) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      await loadConversation(true);
      if (!disposed) timer = setTimeout(poll, 3_000);
    };
    timer = setTimeout(poll, 3_000);
    return () => { disposed = true; clearTimeout(timer); };
  }, [activeRequestId, sending, loadConversation]);

  useEffect(() => {
    if (!transcript.current) return;
    if (followReply.current) transcript.current.scrollTop = transcript.current.scrollHeight;
    else setHasNewReply(true);
  }, [messages]);

  async function sendMessage(retry?: Submission) {
    const submission = retry ?? { message: draft.trim(), requestId: crypto.randomUUID() };
    if (sendingRef.current || activeRequestId || !connection?.available || !submission.message || submission.message.length > MAX_MESSAGE || (pendingRef.current && !retry)) return;
    if (!saveDraft(draftRef.current, submission)) {
      setError('Your message was not sent because its delivery receipt could not be saved. Free some local storage, then try again.');
      return;
    }
    const currentGeneration = generation.current;
    const controller = new AbortController();
    ++loadSequence.current;
    getController.current?.abort();
    sendController.current = controller;
    sendingRef.current = true;
    pendingRef.current = submission;
    setPending(submission);
    setSending(true);
    setError('');
    setAnnouncement('Sending your message to ASHY.');
    followReply.current = true;
    setHasNewReply(false);
    let accepted = false;
    let terminal = false;
    let definitelyRejected = false;
    let streamCharacters = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const current = () => alive.current && generation.current === currentGeneration;

    function acceptSubmission() {
      accepted = true;
      pendingRef.current = null;
      setPending(null);
      if (draftRef.current.trim() === submission.message) draftRef.current = '';
      setDraft(draftRef.current);
      saveDraft(draftRef.current, null);
      setActiveRequestId(submission.requestId);
      setMessages(value => value.some(message => message.role === 'user' && message.requestId === submission.requestId) ? value : [...value, {
        id: `sending-user-${submission.requestId}`, requestId: submission.requestId,
        role: 'user', text: submission.message, createdAt: new Date().toISOString(), status: 'completed',
      }]);
      setAnnouncement('ASHY is thinking about your project.');
    }

    function receive(line: string) {
      if (!line.trim() || !current() || terminal) return;
      const event = JSON.parse(line) as StreamEvent;
      if (event.type === 'started') {
        if (event.requestId !== submission.requestId) throw new Error('The reply could not be matched to your message. Check the saved chat before trying again.');
        acceptSubmission();
      } else if (event.type === 'delta') {
        if (!accepted || typeof event.text !== 'string') throw new Error('The reply was interrupted. Check the saved chat to see what arrived.');
        streamCharacters += event.text.length;
        if (streamCharacters > MAX_STREAM_BUFFER) throw new Error('The reply was too large to display. Check the saved chat.');
        setAnnouncement('ASHY is replying.');
        setMessages(value => {
          const existing = value.find(message => message.role === 'assistant' && message.requestId === submission.requestId);
          const next: ChatMessage = { ...existing, id: existing?.id ?? `streaming-${submission.requestId}`, requestId: submission.requestId, role: 'assistant', text: (existing?.text ?? '') + event.text, createdAt: existing?.createdAt ?? new Date().toISOString(), status: 'running' };
          if (next.text.length > MAX_STREAM_BUFFER) return value;
          return existing ? value.map(message => message.id === existing.id ? next : message) : [...value, next];
        });
      } else if (event.type === 'activity') {
        if (!accepted || !event.activity || typeof event.activity.id !== 'string' || typeof event.activity.title !== 'string' || typeof event.activity.type !== 'string') throw new Error('ASHY’s activity could not be read. Check the saved chat.');
        setMessages(value => {
          const existing = value.find(message => message.role === 'assistant' && message.requestId === submission.requestId);
          const next: ChatMessage = { ...existing, id: existing?.id ?? `streaming-${submission.requestId}`, requestId: submission.requestId,
            role: 'assistant', text: existing?.text ?? '', createdAt: existing?.createdAt ?? new Date().toISOString(), status: 'running',
            activity: mergeAshActivity(existing?.activity ?? [], event.activity) };
          return existing ? value.map(message => message.id === existing.id ? next : message) : [...value, next];
        });
        setAnnouncement(event.activity.title);
      } else if (event.type === 'question') {
        if (!accepted || !event.question?.id || !Array.isArray(event.question.questions)) throw new Error('ASHY’s question could not be read. Check the saved chat.');
        setQuestion(event.question); setAnnouncement('ASHY needs your input to continue.');
      } else if (event.type === 'question_resolved') {
        setQuestion(value => value?.id === event.questionId ? null : value);
      } else if (event.type === 'done') {
        if (!accepted || !event.message || event.message.role !== 'assistant' || typeof event.message.text !== 'string') throw new Error('The reply could not be read. Check the saved chat to recover it.');
        terminal = true;
        setMessages(value => [...value.filter(message => !(message.role === 'assistant' && message.requestId === submission.requestId)), { ...event.message, requestId: submission.requestId }]);
        setActiveRequestId(null);
        setQuestion(null);
        setAnnouncement(event.message.status === 'interrupted' ? 'ASHY stopped. Any partial reply is saved.' : 'ASHY has replied.');
      } else if (event.type === 'error') {
        terminal = true;
        setActiveRequestId(null);
        setQuestion(null);
        throw new Error(typeof event.message === 'string' ? event.message.slice(0, 800) : 'ASHY could not finish this reply.');
      }
    }

    try {
      const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...submission, ...(sourceOrigin ? { sourceOrigin } : {}) }), signal: controller.signal });
      if (!response.ok) {
        definitelyRejected = response.status < 500 && response.status !== 409;
        throw new Error(await responseError(response));
      }
      if (!response.body) throw new Error('The reply connection did not open. Check the saved chat before trying again.');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const result = await reader.read();
        if (!current()) return;
        buffer += decoder.decode(result.value, { stream: !result.done });
        if (buffer.length > MAX_STREAM_BUFFER) throw new Error('The reply was too large to display. Check the saved chat.');
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          receive(line);
        }
        if (result.done) { if (buffer.trim()) receive(buffer); break; }
      }
      if (!terminal) throw new Error('The connection ended before ASHY finished. Check the saved chat; your message will not be sent again automatically.');
    } catch (cause) {
      if (!current() || controller.signal.aborted) return;
      if (definitelyRejected && !accepted) { pendingRef.current = null; setPending(null); saveDraft(draftRef.current, null); }
      setError(cause instanceof Error ? cause.message : 'The connection was interrupted. Check the saved chat before trying again.');
      setAnnouncement(accepted ? 'ASHY’s reply needs checking.' : 'Your message needs checking.');
    } finally {
      if (reader) { try { await reader.cancel(); } catch { /* The stream may already be closed. */ } }
      if (current()) {
        sendingRef.current = false;
        setSending(false);
        setStopping(false);
        await loadConversation(true);
      }
    }
  }

  async function stopReply() {
    if (!activeRequestId || stopping) return;
    const currentGeneration = generation.current;
    const controller = new AbortController();
    cancelController.current = controller;
    setStopping(true);
    try {
      const response = await fetch(`${endpoint}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId: activeRequestId, ...(sourceOrigin ? { sourceOrigin } : {}) }), signal: controller.signal });
      if (!response.ok) throw new Error(await responseError(response));
      if (!alive.current || currentGeneration !== generation.current) return;
      setAnnouncement('Asked ASHY to stop. Waiting for confirmation.');
      if (!sendingRef.current) await loadConversation(true);
    } catch (cause) {
      if (!alive.current || controller.signal.aborted || currentGeneration !== generation.current) return;
      setStopping(false);
      setError(cause instanceof Error ? cause.message : 'ASHY has not confirmed stopping. Please check the chat.');
    }
  }

  async function answerQuestion(answer: AshChatAnswers) {
    if (!activeRequestId || !question) throw new Error('That question is no longer active. Check the saved chat.');
    const expectedQuestion = question.id;
    const currentGeneration = generation.current;
    const response = await fetch(`${endpoint}/answer`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestId: activeRequestId, questionId: expectedQuestion, ...answer, ...(sourceOrigin ? { sourceOrigin } : {}) }) });
    if (!response.ok) throw new Error(await responseError(response));
    if (!alive.current || generation.current !== currentGeneration) return;
    setQuestion(value => value?.id === expectedQuestion ? null : value);
    setAnnouncement('Your answer was sent. ASHY is continuing.');
    if (!sendingRef.current) await loadConversation(true);
  }

  function submit(event: FormEvent) { event.preventDefault(); void sendMessage(); }
  function composerKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      void sendMessage();
    }
  }
  function jumpToReply() {
    followReply.current = true;
    setHasNewReply(false);
    if (transcript.current) transcript.current.scrollTop = transcript.current.scrollHeight;
  }

  return <section className="panel ash-project-chat" aria-labelledby="ash-project-chat-heading">
    <div className="ash-chat-heading"><span className="ash-chat-avatar"><MessageCircle size={22} /></span><div><h3 id="ash-project-chat-heading">Talk to ASHY</h3><p>Workspace assistant · {projectTitle}</p></div><span className={`ash-connection-badge ${connection?.available ? 'connected' : ''}`}>{loading && !connection ? 'Checking connection' : connection?.available ? connection.runtime === 'mac-ollama' ? 'Local model connected' : 'Subscription connected' : 'Connection needed'}</span></div>
    <details className="ash-chat-context-details"><summary>What ASHY can see and do</summary><p className="ash-chat-context">ASHY can work with files, tools and your connected workspace. {scope === 'home' ? 'This conversation starts with a selection of your saved projects, tasks and relevant shared memory.' : <>It starts with this project’s saved next step, a selection from its {linkedCount} linked {linkedCount === 1 ? 'record' : 'records'}, and recent chat history. </>} ASHY can look up more context, organize projects and tasks, and save useful memory when you ask. Available connections determine which external services it can use. The activity below shows what ran and what still needs checking. This is your workspace assistant; it does not automatically inherit the original ChatGPT dot’s private history.</p></details>
    {connection?.available && <p className="ash-chat-model">{connection.runtime === 'mac-ollama' ? 'Mac mini inference · PC tools' : 'Using your ChatGPT subscription'}{connection.model ? ` · ${connection.model}` : ''}</p>}
    {connection?.runtime === 'mac-ollama' && <p className="ash-chat-context">To choose a specialist, start your message with <code>/codex</code> or <code>/claude</code>. Delegation uses that subscription’s allowance.</p>}
    {!loading && connection && !connection.available && <div className="ash-chat-unavailable"><strong>ASHY is not connected here yet.</strong><p>{connection.reason || 'Open this project on the computer with your connected ChatGPT subscription.'}</p></div>}
    {error && <div className="ash-chat-error" role="alert"><p>{error}</p><button className="inline-link" disabled={loading || sending} onClick={() => void loadConversation()}><RefreshCw size={14} />Check saved chat</button></div>}
    {draftWarning && <p className="ash-chat-error" role="alert">{draftWarning}</p>}
    <div ref={transcript} className="ash-chat-transcript" role="region" aria-label={`ASHY conversation for ${projectTitle}`} aria-live="off" tabIndex={0} onScroll={() => {
      const element = transcript.current;
      if (!element) return;
      followReply.current = element.scrollHeight - element.scrollTop - element.clientHeight < 70;
      if (followReply.current) setHasNewReply(false);
    }}>
      {historyTruncated && <p className="ash-chat-history-note">Showing the most recent saved messages.</p>}
      {loading && !messages.length ? <p className="ash-chat-empty"><LoaderCircle className="spin" size={17} />Loading your conversation…</p> : !messages.length && <div className="ash-chat-empty"><p>Ask where to start, untangle a stuck task, or work through an idea.</p><p>You can come back to this {scope === 'home' ? 'conversation' : 'project'} and continue where you left off.</p></div>}
      {messages.map(message => <article className={`ash-chat-message ash-chat-${message.role}`} key={message.id}>
        <div className="ash-message-heading"><strong>{message.role === 'user' ? 'You' : 'ASHY'}</strong><time dateTime={message.createdAt}>{messageTime(message.createdAt)}</time>{message.status === 'running' && <span>{question ? 'Waiting for your input' : 'Working…'}</span>}</div>
        {message.activity?.filter(item => item.type === 'routing' && !message.text.startsWith(item.title)).map(item => <p key={item.id}>{item.title}</p>)}
        {!!message.activity?.length && <details className="ash-chat-activity" open={message.status === 'running'}><summary>Work activity · {message.activity.length}{message.activity.length === 120 ? ' most recent' : ''}</summary>
          <ul>{message.activity.map(item => <li key={item.id} className={`ash-activity-${item.status}`}><span>{item.status === 'completed' ? 'Completed' : item.status === 'failed' ? 'Failed' : message.status === 'running' ? 'Working' : 'Outcome not confirmed'}</span><strong>{item.title}</strong>{item.detail && <p>{item.detail}</p>}</li>)}</ul>
        </details>}
        {message.text && <p>{message.text}</p>}
        {message.role === 'assistant' && message.status !== 'running' && message.requestId &&
          message.activity?.some(item=>item.type==='delegation') && <WorkerVerdicts requestId={message.requestId} />}
        {message.status === 'interrupted' && <p className="ash-message-state">Stopped. {message.text ? 'This reply may be incomplete.' : 'No reply text was saved.'} {!!message.activity?.length && 'Completed work is not undone; check the saved activity.'}</p>}
        {message.status === 'failed' && <p className="ash-message-state">{message.error || 'This reply could not finish.'}</p>}
      </article>)}
      {pending && <article className="ash-chat-message ash-chat-user ash-chat-pending"><div className="ash-message-heading"><strong>You</strong><span>{sending ? 'Sending…' : 'Not yet confirmed'}</span></div><p>{pending.message}</p></article>}
      {busy && !messages.some(message => message.role === 'assistant' && message.status === 'running') && <p className="ash-chat-thinking"><LoaderCircle className="spin" size={15} />{stopping ? 'Waiting for ASHY to stop…' : sending && !activeRequestId ? 'Sending…' : 'ASHY is thinking…'}</p>}
    </div>
    {question && activeRequestId && <AshQuestionCard key={question.id} question={question} onAnswer={answerQuestion} />}
    {hasNewReply && <button className="ash-latest-reply" onClick={jumpToReply}><ArrowDown size={15} />Latest reply</button>}
    <div className="ash-chat-announcement" role="status" aria-live="polite">{announcement}</div>
    {pending && !sending && !activeRequestId && <div className="ash-chat-recovery"><p>Delivery is not confirmed. Check the saved chat first. If you try again, ASHY will reuse this message’s receipt to avoid starting it twice.</p><button className="button secondary small" disabled={!connection?.available || loading} onClick={() => void sendMessage(pending)}>Try this message again</button></div>}
    <form className="ash-chat-composer" onSubmit={submit}>
      <label htmlFor={`ash-message-${projectId}`}>Message ASHY<textarea id={`ash-message-${projectId}`} placeholder="What’s on your mind?" value={draft} maxLength={MAX_MESSAGE} rows={3} readOnly={busy || !!pending} disabled={loading || !connection?.available} onChange={event => changeDraft(event.target.value)} onKeyDown={composerKey} aria-describedby={`ash-composer-help-${projectId}`} /></label>
      <div className="ash-composer-bottom"><p id={`ash-composer-help-${projectId}`}>{pending && !busy ? 'Your message is kept here until delivery is checked.' : 'Enter to send · Shift + Enter for a new line'}</p><div>{busy ? <button className="button secondary small" type="button" disabled={!activeRequestId || stopping} onClick={() => void stopReply()}><Square size={14} />{stopping ? 'Stopping…' : 'Stop reply'}</button> : <button className="button small" type="submit" disabled={loading || !connection?.available || !draft.trim() || !!pending}><Send size={15} />Send to ASHY</button>}</div></div>
    </form>
    {!busy && !error && <button className="ash-check-connection inline-link" disabled={loading} onClick={() => void loadConversation()}><RefreshCw size={13} />{connection?.available ? 'Refresh saved chat' : 'Check connection'}</button>}
  </section>;
}
