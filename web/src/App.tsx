import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchExamples, simulate, simulateSources } from './api'
import { Editor, type Compare } from './components/Editor'
import { GraphDiagram } from './components/GraphDiagram'
import { PipelineDiagram } from './components/PipelineDiagram'
import { QueueCharts, SERIES } from './components/QueueCharts'
import { ResultsTable, Summary } from './components/Results'
import { YamlEditor, type SourceVersion } from './components/YamlEditor'
import { isGraph, type Example, type SimConfig, type SimResults } from './types'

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
      if (isGraph(example.config)) {
        const versions = example.versions.map((v) => ({ id: v.id, text: v.source }))
        setConfig(null)
        setSources(versions)
        setActiveVersion(0)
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
  // The diagram follows the selected run; for graphs, the config comes back from the API.
  const diagramGraph = graphMode ? (selected && isGraph(selected.config) ? selected.config : example && isGraph(example.config) ? example.config : null) : null
  const canRun = graphMode || config !== null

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
          {sources && (
            <YamlEditor
              versions={sources}
              active={activeVersion}
              onSelect={setActiveVersion}
              onChange={updateSource}
              onAdd={addVersion}
              onRemove={removeVersion}
            />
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

          {(config || diagramGraph) && (
            <section className={`panel${stale || running ? ' dimmed' : ''}`}>
              <div className="panel-head">
                <h2>Architecture</h2>
                {results && results.length > 1 && (
                  <div className="run-picker" role="tablist" aria-label="Show run">
                    {results.map((r, k) => (
                      <button
                        key={k}
                        role="tab"
                        aria-selected={k === selectedRun}
                        className={k === selectedRun ? 'selected' : ''}
                        onClick={() => setSelectedRun(k)}
                      >
                        <span className="line-key" style={{ background: SERIES[k % SERIES.length] }} />
                        {r.config.name}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {diagramGraph ? (
                <GraphDiagram config={diagramGraph} result={selected} />
              ) : (
                config && (
                  <PipelineDiagram
                    config={selected && !stale && !isGraph(selected.config) ? selected.config : config}
                    result={stale ? null : selected}
                  />
                )
              )}
              {selected && <Summary result={selected} />}
            </section>
          )}

          {results && (
            <section className={`panel${stale || running ? ' dimmed' : ''}`}>
              <div className="panel-head">
                <h2>Queue depth by {graphMode ? 'node' : 'stage'}</h2>
              </div>
              <QueueCharts results={results} />
            </section>
          )}

          {results && (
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
