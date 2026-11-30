import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fetchExamples, simulate, simulateSources } from './api'
import { Canvas, type Edit, type Selection } from './components/Canvas'
import { Editor, type Compare } from './components/Editor'
import { Inspector } from './components/Inspector'
import { PipelineDiagram } from './components/PipelineDiagram'
import { QueueCharts, SERIES } from './components/QueueCharts'
import { ResultsTable, Summary } from './components/Results'
import { VersionBar, YamlPanel, type SourceVersion } from './components/YamlEditor'
import { editDesign, parseDesign } from './design/doc'
import { isGraph, type Example, type SimConfig, type SimResults } from './types'

// A design to start from scratch: one flow through two services.
const BLANK_SOURCE = `# My design
# Start here: add services, caches and topics with the buttons above the canvas,
# then drag from one card to another to add calls.

name: v1
duration: 120           # seconds to simulate
seed: 1

nodes:
  api: {workers: 100, service_time: 0.005}   # a fleet of servers, simple work
  db:  {workers: 25, service_time: 0.02}     # a typical connection pool, a query each

flows:
  requests:
    rate: 100           # per second
    request:
      node: api
      calls:
        - node: db
`
const BLANK: Example = {
  id: 'blank',
  title: 'Blank design',
  description: 'Your own architecture. Add components, connect them, and run it.',
  config: parseDesign(BLANK_SOURCE).config!,
  versions: [{ id: 'v1', title: 'My design', description: '', source: BLANK_SOURCE, config: parseDesign(BLANK_SOURCE).config! }],
}

// Edited designs live in this browser, per example.
const storageKey = (exampleId: string) => `archsim:design:${exampleId}`
function loadSaved(exampleId: string): SourceVersion[] | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(exampleId)) ?? 'null')
    return Array.isArray(saved) && saved.every((v) => typeof v?.id === 'string' && typeof v?.text === 'string') ? saved : null
  } catch {
    return null
  }
}
const original = (example: Example): SourceVersion[] => example.versions.map((v) => ({ id: v.id, text: v.source }))
const same = (a: SourceVersion[], b: SourceVersion[]) => JSON.stringify(a) === JSON.stringify(b)

// A comparison worth seeing when each example first loads.
const STARTER_COMPARISONS: Record<string, Compare> = {
  'video-upload': { stage: 'transcode', values: '150, 200, 250' },
  'email-notifications': { stage: 'send', values: '60, 70, 80' },
}
const DEFAULT_EXAMPLE = 'video-upload'
const NO_COMPARE: Compare = { stage: '', values: '' }

function varyString(compare: Compare): string | null {
  const values = compare.values
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
  return compare.stage && values.length ? `${compare.stage}.workers=${values.join(',')}` : null
}

export default function App() {
  const [examples, setExamples] = useState<Example[]>([])
  const [exampleId, setExampleId] = useState<string>('')
  const [config, setConfig] = useState<SimConfig | null>(null) // pipelines: edited as a form
  const [sources, setSources] = useState<SourceVersion[] | null>(null) // graphs: edited as YAML
  const [activeVersion, setActiveVersion] = useState(0)
  const [compare, setCompare] = useState<Compare>(NO_COMPARE)
  const [results, setResults] = useState<SimResults[] | null>(null)
  const [selectedRun, setSelectedRun] = useState(0)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [selection, setSelection] = useState<Selection>(null)
  const [showFile, setShowFile] = useState(false) // the YAML instead of the editor
  // Beginners see servers, databases, caches and traffic; advanced shows topics, async calls and failures.
  const [advanced, setAdvanced] = useState(() => localStorage.getItem('archsim:advanced') === '1')
  useEffect(() => localStorage.setItem('archsim:advanced', advanced ? '1' : '0'), [advanced])
  const requestId = useRef(0)

  const run = useCallback(async (input: SimConfig | SourceVersion[], cmp: Compare) => {
    const id = ++requestId.current
    setRunning(true)
    setError(null)
    try {
      const res = Array.isArray(input)
        ? await simulateSources(input.map((v) => v.text))
        : await simulate(input, varyString(cmp))
      if (id !== requestId.current) return // a newer run started
      setResults(res)
      setSelectedRun((current) => (current < res.length ? current : 0))
      setStale(false)
    } catch (e) {
      if (id === requestId.current) setError((e as Error).message)
    } finally {
      if (id === requestId.current) setRunning(false)
    }
  }, [])

  const loadExample = useCallback(
    (example: Example, run_ = 0) => {
      setExampleId(example.id)
      setSelectedRun(run_)
      setResults(null)
      setSelection(null)
      if (isGraph(example.config)) {
        const versions = loadSaved(example.id) ?? original(example)
        setConfig(null)
        setSources(versions)
        setActiveVersion(Math.min(run_, versions.length - 1))
        setCompare(NO_COMPARE)
        void run(versions, NO_COMPARE)
        return
      }
      const cmp = STARTER_COMPARISONS[example.id] ?? NO_COMPARE
      setSources(null)
      setConfig(example.config)
      setCompare(cmp)
      void run(example.config, cmp)
    },
    [run],
  )

  useEffect(() => {
    fetchExamples()
      .then((list) => {
        list = [...list, BLANK]
        setExamples(list)
        // ?example=web-shop opens that example directly.
        const wanted = new URLSearchParams(window.location.search).get('example') ?? DEFAULT_EXAMPLE
        const first = list.find((e) => e.id === wanted) ?? list.find((e) => e.id === DEFAULT_EXAMPLE) ?? list[0]
        // ?run=2 shows the third run (e.g. v3) in the diagram.
        const runIndex = Number(new URLSearchParams(window.location.search).get('run') ?? 0) || 0
        if (first) loadExample(first, runIndex)
      })
      .catch((e: Error) => setError(`${e.message}. Is the API running? Start it with: archsim serve`))
  }, [loadExample])

  // Ctrl/Cmd + Enter runs the simulation from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== 'Enter') return
      if (sources) void run(sources, compare)
      else if (config) void run(config, compare)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [config, sources, compare, run])

  const updateConfig = (next: SimConfig) => {
    setConfig(next)
    setStale(true)
  }
  const updateCompare = (next: Compare) => {
    setCompare(next)
    setStale(true)
  }

  const updateSource = (index: number, text: string) => {
    setSources((current) => current && current.map((v, i) => (i === index ? { ...v, text } : v)))
    setStale(true)
  }
  const addVersion = () => {
    if (!sources) return
    const ids = new Set(sources.map((v) => v.id))
    let n = sources.length + 1
    while (ids.has(`v${n}`)) n++
    const id = `v${n}`
    // Rename the copy so its column is labelled by its version.
    const text = sources[activeVersion].text.replace(/^name:.*$/m, `name: ${id}`)
    setSources([...sources, { id, text }])
    setActiveVersion(sources.length)
    setStale(true)
  }
  const removeVersion = (index: number) => {
    if (!sources || sources.length < 2) return
    setSources(sources.filter((_, i) => i !== index))
    setActiveVersion(Math.max(0, Math.min(activeVersion, sources.length - 2)))
    setStale(true)
  }

  const example = examples.find((e) => e.id === exampleId)
  const selected = results?.[selectedRun] ?? null
  const graphMode = sources !== null
  const canRun = graphMode || config !== null

  // The design being edited, parsed live from its YAML so the canvas follows every keystroke.
  const activeText = sources?.[activeVersion]?.text ?? ''
  const parsed = useMemo(() => (graphMode ? parseDesign(activeText) : null), [graphMode, activeText])
  const modified = !!(sources && example && !same(sources, original(example)))

  // Save edits in this browser; forget them when they match the original again.
  useEffect(() => {
    if (!sources || !example) return
    if (same(sources, original(example))) localStorage.removeItem(storageKey(example.id))
    else localStorage.setItem(storageKey(example.id), JSON.stringify(sources))
  }, [sources, example])

  // In graph mode a version tab and its run are one thing: picking either picks both.
  const showVersion = (i: number) => {
    setActiveVersion(i)
    setSelectedRun(i)
    setSelection(null)
  }
  const onEdit = (edit: Edit) => {
    const cfg = parsed?.config
    if (!cfg) return
    updateSource(activeVersion, editDesign(activeText, (doc) => edit(doc, cfg)))
  }
  const resetDesign = () => {
    if (!example) return
    const versions = original(example)
    setSources(versions)
    setActiveVersion(0)
    setSelectedRun(0)
    setSelection(null)
    void run(versions, NO_COMPARE)
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            <svg viewBox="0 0 32 32" width="24" height="24">
              <rect width="32" height="32" rx="7" fill="var(--series-1)" />
              <path d="M6 22h4v-6H6zM14 22h4V10h-4zM22 22h4v-9h-4z" fill="#fff" />
            </svg>
          </span>
          <span className="brand-name">ArchSim</span>
          <span className="tagline">Find the bottleneck before your users do</span>
        </div>
        <div className="topbar-actions">
          <label className="example-picker">
            <span>Example</span>
            <select
              value={exampleId}
              onChange={(e) => {
                const ex = examples.find((x) => x.id === e.target.value)
                if (ex) loadExample(ex)
              }}
            >
              {examples.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.title}
                </option>
              ))}
            </select>
          </label>
          {sources && (
            <VersionBar
              versions={sources}
              active={activeVersion}
              labels={sources.map((v, i) => results?.[i]?.config.name ?? v.id)}
              onSelect={showVersion}
              onAdd={addVersion}
              onRemove={removeVersion}
            />
          )}
          <button
            className={`primary${stale ? ' attention' : ''}`}
            disabled={!canRun || running}
            onClick={() => (sources ? void run(sources, compare) : config && void run(config, compare))}
            title="Ctrl + Enter"
          >
            {running ? 'Running…' : stale ? 'Run again' : 'Run simulation'}
          </button>
        </div>
      </header>

      <div className={`layout${graphMode ? ' wide-sidebar' : ''}`}>
        <aside className="sidebar">
          {config && <Editor config={config} onChange={updateConfig} compare={compare} onCompareChange={updateCompare} />}
          {sources && showFile && (
            <YamlPanel version={sources[activeVersion]} onChange={(text) => updateSource(activeVersion, text)} onBack={() => setShowFile(false)} />
          )}
          {sources && !showFile && (
            <>
              <section className="inspector-section">
                {parsed?.config ? (
                  <Inspector advanced={advanced} config={parsed.config} selection={selection} onSelect={setSelection} onEdit={onEdit} />
                ) : (
                  <p className="hint">
                    The file has a problem.{' '}
                    <button className="link" onClick={() => setShowFile(true)}>
                      Fix it in the file view
                    </button>
                  </p>
                )}
              </section>
              <div className="sidebar-footer">
                <label>
                  <input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} /> Show advanced options
                </label>
                <span className="hint">Topics, hand-offs that don't wait, retries, outages, and other failures.</span>
                <div>
                  <button className="link" onClick={() => setShowFile(true)}>
                    View as a file (YAML)
                  </button>
                  {modified && (
                    <>
                      {' · '}
                      <button className="link" onClick={resetDesign}>
                        Reset to the original
                      </button>
                    </>
                  )}
                </div>
                <span className="hint">Your changes are saved in this browser.</span>
              </div>
            </>
          )}
        </aside>

        <main className="content">
          {example && (
            <div className="intro">
              <h1>{example.title}</h1>
              <p>{example.description}</p>
            </div>
          )}

          {error && (
            <div className="error" role="alert">
              <span className="badge critical">
                <span aria-hidden>✕</span> Error
              </span>{' '}
              {error}
            </div>
          )}

          {(config || graphMode) && (
            <section className={`panel${(stale || running) && !graphMode ? ' dimmed' : ''}`}>
              <div className="panel-head">
                <h2>Architecture{graphMode && sources && sources.length > 1 ? `: ${sources[activeVersion]?.id}` : ''}</h2>
                {results && results.length > 1 && !graphMode && (
                  <div className="run-picker" role="tablist" aria-label="Show run">
                    {results.map((r, k) => (
                      <button
                        key={k}
                        role="tab"
                        aria-selected={k === selectedRun}
                        className={k === selectedRun ? 'selected' : ''}
                        onClick={() => (graphMode ? showVersion(k) : setSelectedRun(k))}
                      >
                        <span className="line-key" style={{ background: SERIES[k % SERIES.length] }} />
                        {r.config.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {graphMode ? (
                parsed?.config ? (
                  <Canvas
                    advanced={advanced}
                    config={parsed.config}
                    result={stale ? null : (results?.[activeVersion] ?? null)}
                    selection={selection}
                    onSelect={(s) => {
                      setSelection(s)
                      if (s) setShowFile(false)
                    }}
                    onEdit={onEdit}
                  />
                ) : (
                  <div className="error" role="alert">
                    <span className="badge critical">
                      <span aria-hidden>✕</span> YAML
                    </span>{' '}
                    {parsed?.error}{' '}
                    <button className="link" onClick={() => setShowFile(true)}>
                      Fix it in the file view
                    </button>
                  </div>
                )
              ) : (
                config && (
                  <PipelineDiagram
                    config={selected && !stale && !isGraph(selected.config) ? selected.config : config}
                    result={stale ? null : selected}
                  />
                )
              )}
              {selected && (
                <div className={stale || running ? 'dimmed' : ''}>
                  {stale && graphMode && <p className="hint">The design changed since the last run. Run it again to update the results.</p>}
                  <Summary result={selected} />
                </div>
              )}
            </section>
          )}

          {results && graphMode && (
            <details className={`panel results-details${stale || running ? ' dimmed' : ''}`}>
              <summary>
                Details: {results.length > 1 ? 'every version side by side, ' : ''}queues over time, and every number
              </summary>
              <h2>{results.length > 1 ? 'Comparison' : 'All metrics'}</h2>
              <ResultsTable results={results} />
              <h2>Requests waiting at each component</h2>
              <QueueCharts results={results} />
            </details>
          )}

          {results && !graphMode && (
            <section className={`panel${stale || running ? ' dimmed' : ''}`}>
              <div className="panel-head">
                <h2>Queue depth by stage</h2>
              </div>
              <QueueCharts results={results} />
            </section>
          )}

          {results && !graphMode && (
            <section className={`panel${stale || running ? ' dimmed' : ''}`}>
              <div className="panel-head">
                <h2>{results.length > 1 ? 'Comparison' : 'All metrics'}</h2>
              </div>
              <ResultsTable results={results} />
            </section>
          )}
        </main>
      </div>
    </div>
  )
}
