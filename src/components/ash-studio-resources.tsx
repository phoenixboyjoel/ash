'use client';

import { useEffect, useState } from 'react';
import { ArrowLeft, ChevronRight, FolderOpen, Gamepad2, RefreshCw, Search, Wrench } from 'lucide-react';
import { request } from '@/lib/daybook-request';
import type { GameInventoryEntry, GameInventoryView, ToolkitEntry, ToolkitView } from '@/lib/ash-studio-resources-types';

import { gameShelf, gameShelves, referenceSection, referenceSections, type GameShelf } from '@/lib/ash-game-shelves';

const stageLabels: Record<GameInventoryEntry['status'], string> = {
  concept: 'Concept', prototype: 'Prototype', playable: 'Playable', released: 'Released', unknown: 'Unknown',
};
const availabilityLabels: Record<ToolkitEntry['availability'], string> = {
  verified: 'Verified', configured: 'Configured · not verified', 'research-only': 'Research only', unavailable: 'Unavailable',
};
const whereLabels: Record<ToolkitEntry['where'], string> = { pc: 'Windows PC', mac: 'Mac mini', subscription: 'Subscription host', service: 'External service' };
const routeLabels: Record<ToolkitEntry['route'], string> = { direct: 'Direct', codex: 'Codex worker', claude: 'Claude worker', 'not-connected': 'Not connected' };
const validDate = (date: string | null) => date && Number.isFinite(Date.parse(date)) ? new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : 'Unknown';
const knownEngine = (entry: GameInventoryEntry) => entry.engine?.trim() || 'Unknown';
const matches = (query: string, fields: string[]) => {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const searchable = fields.join('\n').toLocaleLowerCase();
  return terms.every(term => searchable.includes(term));
};

export function filterGames(entries: GameInventoryEntry[], query: string, engine: string, stage: string) {
  return entries.filter(game => (!engine || knownEngine(game) === engine) && (!stage || game.status === stage) && matches(query, [
    game.title, ...game.aliases, game.hook, knownEngine(game), game.ownerStatus || '', game.notes, ...game.tags, ...game.locations,
    ...game.reusableAssets, ...game.unknowns, ...game.sources.flatMap(source => [source.label, source.kind, source.ref]),
  ]));
}

export function filterToolkit(entries: ToolkitEntry[], query: string, category: string, availability: string) {
  return entries.filter(tool => (!category || tool.category === category) && (!availability || tool.availability === availability) && matches(query, [
    tool.name, tool.category, tool.summary, whereLabels[tool.where], routeLabels[tool.route], availabilityLabels[tool.availability], tool.cost, ...tool.when, ...tool.how, ...tool.limits,
  ]));
}

function validInventory(value: unknown): value is GameInventoryView {
  const data = value as GameInventoryView | null;
  return !!data && data.schemaVersion === 1 && Array.isArray(data.entries) && Array.isArray(data.coverage?.sources) && Array.isArray(data.coverage?.limitations);
}
function validToolkit(value: unknown): value is ToolkitView {
  const data = value as ToolkitView | null;
  return !!data && data.schemaVersion === 1 && Array.isArray(data.entries) && !!data.policy;
}

function useResource<T>(path: string, validate: (data: unknown) => data is T) {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let disposed = false;
    setLoading(true); setError('');
    void request<unknown>(path, { signal: controller.signal }).then(value => {
      if (disposed) return;
      if (!validate(value)) throw new Error('This saved registry has an unexpected format. Please check the connection.');
      setData(value);
    }).catch((cause: unknown) => {
      if (!disposed) setError(cause instanceof Error ? cause.message : 'This saved registry could not be loaded.');
    }).finally(() => { if (!disposed) setLoading(false); });
    return () => { disposed = true; controller.abort(); };
  }, [path, validate, refresh]);
  return { data, error, loading, retry: () => setRefresh(value => value + 1) };
}

function List({ title, items }: { title: string; items: string[] }) {
  return items.length > 0 ? <div className="studio-resources-list"><h3>{title}</h3><ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul></div> : null;
}

function Filters({ id, query, onQuery, children }: { id: string; query: string; onQuery: (value: string) => void; children: React.ReactNode }) {
  return <div className="studio-resources-filters">
    <label className="studio-resources-search" htmlFor={id}><span>Search</span><span><Search size={18} aria-hidden="true" /><input type="search" id={id} value={query} onChange={event => onQuery(event.target.value)} placeholder="Name, keyword, location…" /></span></label>
    {children}
  </div>;
}

export function GameCard({ game }: { game: GameInventoryEntry }) {
  return <article className="studio-resource-card">
    <div className="studio-resource-title"><h2>{game.title}</h2><span className="studio-resource-chip">{stageLabels[game.status] || game.status}</span></div>
    <p className="studio-resource-meta">{knownEngine(game)} · Owner status: {game.ownerStatus || 'Unknown'} · Evidence as of {validDate(game.asOf)}</p>
    {game.aliases.length > 0 && <p className="studio-resource-meta">Also known as: {game.aliases.join('; ')}</p>}
    <p>{game.hook || 'No sourced pitch description available.'}</p>
    {game.tags.length > 0 && <div className="studio-resource-tags">{game.tags.map(tag => <span key={tag}>{tag}</span>)}</div>}
    <details className="studio-resource-details"><summary>Evidence, locations and notes ({game.sources.length} sources)</summary>
      {game.notes && <p>{game.notes}</p>}
      <List title="Known locations" items={game.locations} />
      <List title="Reusable assets" items={game.reusableAssets} />
      <List title="Still unknown" items={game.unknowns} />
      <h3>Source references</h3>
      {game.sources.length ? <ul className="studio-resource-evidence">{game.sources.map((source, index) => <li key={index}><strong>{source.label}</strong> <span className="studio-resource-meta">· {source.kind}{source.date ? ` · ${validDate(source.date)}` : ''}</span><code>{source.ref}</code></li>)}</ul> : <p>No source references are available for this entry.</p>}
    </details>
  </article>;
}

export function GameShelfIndex({ entries, onSelect }: {
  entries: GameInventoryEntry[]; onSelect: (shelf: GameShelf) => void;
}) {
  return <div className="game-shelf-index" role="group" aria-label="Game Library shelves">
    {gameShelves.map(({ id, name }) => {
      const games = entries.filter(game => gameShelf(game) === id);
      if (!games.length) return null;
      return <button type="button" className="game-shelf-link" key={id} onClick={() => onSelect(id)}>
        <FolderOpen size={22} aria-hidden="true" />
        <span><strong>{name}</strong><small>{id === 'reference' ? 'Alternate builds, research, partner work and archives' : games.slice(0, 3).map(game => game.title).join(' · ')}</small></span>
        <span className="game-shelf-total">{games.length}</span><ChevronRight size={16} aria-hidden="true" />
      </button>;
    })}
  </div>;
}

function GameResults({ games, showReferenceSections }: { games: GameInventoryEntry[]; showReferenceSections: boolean }) {
  const cards = (rows: GameInventoryEntry[]) => <div className="studio-resources-grid">{rows.map(game => <GameCard key={game.id} game={game} />)}</div>;
  if (!showReferenceSections) return cards(games);
  return <div className="game-reference-sections">
    {referenceSections.map(section => {
      const rows = games.filter(game => referenceSection(game) === section);
      if (!rows.length) return null;
      return <details key={section} className="game-reference-section"><summary>{section} <span>{rows.length}</span></summary>{cards(rows)}</details>;
    })}
  </div>;
}

export function AshGameLibrary() {
  const { data, error, loading, retry } = useResource('/api/daybook/game-inventory', validInventory);
  const [query, setQuery] = useState('');
  const [engine, setEngine] = useState('');
  const [stage, setStage] = useState('');
  const [shelf, setShelf] = useState<GameShelf | null>(null);
  const entries = data?.entries || [];
  const engines = Array.from(new Set(entries.map(knownEngine))).sort();
  const scope = shelf ? entries.filter(game => gameShelf(game) === shelf) : entries;
  const filtering = Boolean(query.trim() || engine || stage);
  const browsing = !shelf && !filtering;
  const results = filterGames(scope, query, engine, stage);
  return <section className="studio-resources" aria-labelledby="ash-game-library-title">
    <div className="studio-resources-header"><div><p className="home-eyebrow"><Gamepad2 size={17} aria-hidden="true" />Studio · saved history</p><h1 id="ash-game-library-title">Game Library</h1><p>Browse by the latest recorded build or pitch. Search all shelves from this page.</p></div><button className="studio-resource-refresh" disabled={loading} onClick={retry}><RefreshCw size={18} aria-hidden="true" />{loading ? 'Loading…' : 'Refresh library'}</button></div>
    {error && <p className="studio-resource-error" role="alert">{error}{data ? ' Showing the last successful read.' : ''}</p>}
    {!data && loading && <p role="status">Reading the compiled game inventory…</p>}
    {data && <>
      <details className="studio-resource-coverage"><summary>Source coverage and limitations · {validDate(data.compiledAt)} · {entries.length} entries</summary>
        <p>Counts describe the material inspected, not a guarantee that every older discussion or folder was recovered.</p>
        <ul>{data.coverage.sources.map((source, index) => <li key={index}><strong>{source.label} · {source.count}</strong><p>{source.scope}</p>{source.limitation && <p>{source.limitation}</p>}</li>)}</ul>
        <List title="Known gaps" items={data.coverage.limitations} />
      </details>
      {shelf && <nav className="game-shelf-crumb" aria-label="Game Library location"><button type="button" onClick={() => setShelf(null)}><ArrowLeft size={16} aria-hidden="true" /> All shelves</button><span aria-current="page">{gameShelves.find(item => item.id === shelf)?.name}</span></nav>}
      <Filters id="ash-game-search" query={query} onQuery={setQuery}>
        <label>Engine<select value={engine} onChange={event => setEngine(event.target.value)}><option value="">All engines</option>{engines.map(value => <option key={value}>{value}</option>)}</select></label>
        <label>Evidence stage<select value={stage} onChange={event => setStage(event.target.value)}><option value="">All stages</option>{Object.entries(stageLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      </Filters>
      <p className="studio-resource-count" role="status">{browsing ? `${entries.length} library entries` : `${results.length} of ${scope.length} entries`}</p>
      {browsing && entries.length ? <GameShelfIndex entries={entries} onSelect={setShelf} /> :
        results.length ? <GameResults games={results} showReferenceSections={shelf === 'reference' && !filtering} /> :
        <div className="home-empty"><h3>{entries.length ? 'No matching games' : 'No inventory entries yet'}</h3><p>{entries.length ? 'Try another search or browse all shelves.' : 'Review coverage to see what sources were available.'}</p>{entries.length > 0 && <button className="home-text-action" onClick={() => { setQuery(''); setEngine(''); setStage(''); setShelf(null); }}>Show all shelves</button>}</div>}
    </>}
  </section>;
}

export function ToolkitCard({ tool }: { tool: ToolkitEntry }) {
  return <article className="studio-resource-card">
    <div className="studio-resource-title"><h2>{tool.name}</h2><span data-availability={tool.availability} className="studio-resource-chip">{availabilityLabels[tool.availability]}</span></div>
    <p className="studio-resource-meta">{tool.category} · {whereLabels[tool.where]} · {routeLabels[tool.route]}</p>
    <p>{tool.summary}</p>
    <p className="studio-resource-cost"><strong>Cost:</strong> {tool.cost}</p>
    <p className="studio-resource-meta">{tool.verifiedAt ? `Last checked: ${validDate(tool.verifiedAt)}` : 'No verified check date recorded'}</p>
    <details className="studio-resource-details"><summary>When to use, invocation and limits</summary>
      <List title="When to use" items={tool.when} />
      <List title="How to request it" items={tool.how} />
      <List title="Limits and prerequisites" items={tool.limits} />
      {tool.docs.length > 0 && <div className="studio-resources-list"><h3>Documentation</h3><ul>{tool.docs.map((doc, index) => <li key={index}>{/^https:\/\//i.test(doc.url) ? <a href={doc.url} target="_blank" rel="noreferrer">{doc.label}</a> : <span>{doc.label} — {doc.url}</span>}</li>)}</ul></div>}
    </details>
  </article>;
}

export function AshToolkit() {
  const { data, error, loading, retry } = useResource('/api/daybook/toolkit', validToolkit);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [availability, setAvailability] = useState('');
  const tools = data?.entries || [];
  const categories = Array.from(new Set(tools.map(tool => tool.category))).sort();
  const results = filterToolkit(tools, query, category, availability);
  return <section className="studio-resources" aria-labelledby="ash-toolkit-title">
    <div className="studio-resources-header"><div><p className="home-eyebrow"><Wrench size={17} aria-hidden="true" />Studio · capability registry</p><h1 id="ash-toolkit-title">Toolkit</h1><p>What ASHY can use directly or through a worker, where the capability runs, and how to request it. Availability is recorded evidence, not a live guarantee.</p></div><button className="studio-resource-refresh" disabled={loading} onClick={retry}><RefreshCw size={18} aria-hidden="true" />{loading ? 'Loading…' : 'Refresh toolkit'}</button></div>
    {error && <p className="studio-resource-error" role="alert">{error}{data ? ' Showing the last successful read.' : ''}</p>}
    {!data && loading && <p role="status">Reading ASHY’s toolkit…</p>}
    {data && <>
      <div className="studio-resource-coverage"><h2>Operating policy</h2><p>Routine inference stays local. Supported native subscription workers are allowed; paid API inference and external spend are not authorized. A tool listed here is not automatically connected to ASHY.</p><p className="studio-resource-meta">Registry compiled {validDate(data.compiledAt)}.</p></div>
      <Filters id="ash-tool-search" query={query} onQuery={setQuery}>
        <label>Category<select value={category} onChange={event => setCategory(event.target.value)}><option value="">All categories</option>{categories.map(value => <option key={value}>{value}</option>)}</select></label>
        <label>Availability<select value={availability} onChange={event => setAvailability(event.target.value)}><option value="">All availability states</option>{Object.entries(availabilityLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
      </Filters>
      <p className="studio-resource-count" role="status">{results.length} of {tools.length} tools</p>
      {results.length ? <div className="studio-resources-grid">{results.map(tool => <ToolkitCard key={tool.id} tool={tool} />)}</div> : <div className="home-empty"><h3>{tools.length ? 'No matching tools' : 'No toolkit entries yet'}</h3><p>{tools.length ? 'Try another search or reset the filters.' : 'The saved registry does not contain capability records.'}</p>{tools.length > 0 && <button className="home-text-action" onClick={() => { setQuery(''); setCategory(''); setAvailability(''); }}>Clear filters</button>}</div>}
    </>}
  </section>;
}
