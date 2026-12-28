import {
  Background, Controls, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, useUpdateNodeInternals,
  type Edge as FlowEdge, type Node, type NodeChange, type NodeProps, type OnNodesChange,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useEffect, useRef, useState } from 'react'
import { firstStep, portsOf, workflowProblems, type Port, type Step, type StepType, type Workflow } from '../shared/workflow.ts'
import type { Bot, BotConfig } from '../shared/bot.ts'
import type { McpServer } from '../shared/mcp.ts'
import type { Provider } from '../shared/provider.ts'
import { Icon } from './Icon.tsx'
import { StepFields } from './StepFields.tsx'
import { TryStep } from './TryStep.tsx'
import { addStep, connect, incomplete, layout, removeSteps, STEP_GROUPS, STEP_LABELS, summary, updateStep } from './steps.ts'

type StepNode = Node<{ step: Step; problem: string | undefined; first: boolean }, 'step'>
type Props = {
  config: BotConfig
  /** The saved bot, if there is one. */
  bot: Bot | null
  servers: McpServer[]
  botNames: string[]
  providers: Provider[]
  onChange: (update: (workflow: Workflow) => Workflow) => void
  onOpenRun: (runId: string) => void
}
const NO_WORKFLOW: Workflow = { steps: [], edges: [] }

const DRAG_TYPE = 'application/x-mithril-step'
const NODE_TYPES = { step: StepCard }
const PORT_LABELS: Record<Exclude<Port, `is ${string}`>, string> = {
  next: '', true: 'yes', false: 'no', again: 'again', done: 'done', item: 'each item', error: 'if it fails', denied: 'if you say no', limit: 'if it gives up', other: 'anything else',
}
const labelOf = (port: Port) => (port in PORT_LABELS ? PORT_LABELS[port as keyof typeof PORT_LABELS] : port.slice(3))
/** The canvas looks for these in the page, where quotes in the text of a case would get in the way. */
const handleOf = (port: Port) => encodeURIComponent(port)

export const Canvas = (props: Props) => (
  <ReactFlowProvider>
    <Editor {...props} />
  </ReactFlowProvider>
)

function Editor({ config, bot, servers, botNames, providers, onChange, onOpenRun }: Props) {
  const { workflow: saved, secrets, connections } = config
  const workflow = saved ?? NO_WORKFLOW
  const flow = useReactFlow()
  /** What the canvas tracks about each step that is not part of the workflow, such as its size. */
  const [view, setView] = useState<Record<string, Partial<StepNode>>>({})
  const [selected, setSelected] = useState<string | null>(null)
  /** A step added by clicking, to bring into view once its size is known. */
  const showWhenDrawn = useRef<string | null>(null)
  useEffect(() => {
    if (!showWhenDrawn.current || !view[showWhenDrawn.current]?.measured) return
    showWhenDrawn.current = null
    const frame = requestAnimationFrame(() => void flow.fitView({ maxZoom: 1, padding: 0.12 }))
    return () => cancelAnimationFrame(frame)
  }, [view])
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null)

  const places = layout(workflow)
  const missing = incomplete(workflow)
  const first = firstStep(workflow)?.id
  const nodes = workflow.steps.map((step): StepNode => ({
    ...view[step.id],
    id: step.id,
    type: 'step',
    position: places.get(step.id) ?? { x: 0, y: 0 },
    selected: step.id === selected,
    ariaLabel: `${STEP_LABELS[step.type].name} step ${step.id}`,
    data: { step, problem: missing.get(step.id), first: step.id === first },
  }))
  const edges = workflow.edges.map(({ from, to, when }): FlowEdge => {
    const id = `${from} ${when}`
    return {
      id, source: from, target: to, sourceHandle: handleOf(when), label: labelOf(when), selected: id === selectedEdge,
      type: 'smoothstep', markerEnd: { type: MarkerType.ArrowClosed },
    }
  })

  const onNodesChange: OnNodesChange<StepNode> = (changeset) => {
    const changes: NodeChange<StepNode>[] = [...changeset]
    const removed = changes.flatMap((change) => (change.type === 'remove' ? [change.id] : []))
    const moved = new Map(changes.flatMap((change) => (change.type === 'position' && change.position ? [[change.id, change.position] as const] : [])))
    for (const change of changes) {
      if (change.type === 'dimensions') setView((current) => ({ ...current, [change.id]: { ...current[change.id], measured: change.dimensions } }))
      if (change.type === 'select') setSelected((current) => (change.selected ? change.id : current === change.id ? null : current))
    }
    if (moved.size > 0) {
      const at = (step: Step) => {
        const { x, y } = moved.get(step.id) ?? places.get(step.id) ?? { x: 0, y: 0 }
        return { x: Math.round(x), y: Math.round(y) }
      }
      onChange((current) => ({ ...current, steps: current.steps.map((step) => ({ ...step, position: at(step) })) }))
    }
    if (removed.length > 0) onChange((current) => removeSteps(current, removed))
  }
  const add = (type: StepType, position: { x: number; y: number } | null) => {
    const added = addStep(workflow, type, position, selected)
    onChange(() => added.workflow)
    setSelected(added.id)
    setSelectedEdge(null)
    if (!position) showWhenDrawn.current = added.id
  }

  const step = workflow.steps.find(({ id }) => id === selected)
  const problems = [...[...missing].map(([id, message]) => `${id}: ${message}`), ...(missing.size === 0 ? workflowProblems(workflow, secrets, connections) : [])]
  return (
    <div className="canvas-tab">
      <div className="canvas-body">
        <div className="palette" role="toolbar" aria-label="Add a step" aria-orientation="vertical">
          {STEP_GROUPS.map(({ name, types }) => (
            <div key={name} role="group" aria-label={name}>
              <h2>{name}</h2>
              {types.map((type) => (
                <button
                  key={type}
                  type="button"
                  draggable
                  title={`${STEP_LABELS[type].about}. Click to add, or drag onto the canvas.`}
                  onDragStart={(event) => event.dataTransfer.setData(DRAG_TYPE, type)}
                  onClick={() => add(type, null)}
                >
                  <Icon name={type} />
                  {STEP_LABELS[type].name}
                </button>
              ))}
            </div>
          ))}
        </div>
        <div
          className="canvas"
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            const type = event.dataTransfer.getData(DRAG_TYPE)
            if (!Object.hasOwn(STEP_LABELS, type)) return
            event.preventDefault()
            const { x, y } = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY })
            add(type as StepType, { x: Math.round(x), y: Math.round(y) })
          }}
        >
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={(changeset) => {
              const changes = [...changeset]
              for (const change of changes) if (change.type === 'select') setSelectedEdge(change.selected ? change.id : null)
              const removed = changes.flatMap((change) => (change.type === 'remove' ? [change.id] : []))
              if (removed.length > 0) onChange((current) => ({ ...current, edges: current.edges.filter(({ from, when }) => !removed.includes(`${from} ${when}`)) }))
            }}
            onConnect={({ source, target, sourceHandle }) =>
              onChange((current) => connect(current, { from: source, to: target, when: decodeURIComponent(sourceHandle ?? 'next') as Port }))
            }
            deleteKeyCode={['Delete', 'Backspace']}
            forceColorMode="dark"
            fitView
            fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
            proOptions={{ hideAttribution: false }}
          >
            <Background />
            <Controls showInteractive={false} />
          </ReactFlow>
          {workflow.steps.length === 0 && <p className="canvas-empty">Pick a first step on the left, or drag one here.</p>}
        </div>
        {step && (
          <aside className="inspector" aria-label={`Step ${step.id}`}>
            <StepFields
              key={step.id}
              step={step}
              workflow={workflow}
              secrets={secrets}
              servers={servers}
              connections={connections}
              botNames={botNames}
              providers={providers}
              onChange={(changed) => onChange((current) => updateStep(current, changed))}
              onRenamed={(renamed, id) => {
                onChange(() => renamed)
                setSelected(id)
              }}
              onDelete={() => {
                onChange((current) => removeSteps(current, [step.id]))
                setSelected(null)
              }}
            />
            <TryStep key={`try ${step.id}`} step={step} config={config} bot={bot} problem={missing.get(step.id)} onOpenRun={onOpenRun} />
          </aside>
        )}
      </div>
      {problems.length > 0 && (
        <ul className="problems" aria-label="Problems">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}
    </div>
  )
}

function StepCard({ data: { step, problem, first } }: NodeProps<StepNode>) {
  const all = portsOf(step)
  const ports = all.filter((port) => port !== 'error')
  const refresh = useUpdateNodeInternals()
  // The canvas does not notice by itself when a step gets other ways out.
  useEffect(() => refresh(step.id), [step.id, ports.join('\n')])
  return (
    <div className={`step-card${problem ? ' step-problem' : ''}`}>
      <Handle type="target" position={Position.Top} />
      <div className="step-kind">
        <Icon name={step.type} />
        {STEP_LABELS[step.type].name}
        {first && <span> · first</span>}
      </div>
      <strong>{step.id}</strong>
      <div className="step-summary">{problem ?? summary(step).split('\n')[0]}</div>
      {ports.map((port, index) => (
        <Handle key={port} id={handleOf(port)} type="source" position={Position.Bottom} style={{ left: `${((index + 1) * 100) / (ports.length + 1)}%` }} title={labelOf(port)} />
      ))}
      {ports.length < all.length && <Handle id="error" className="handle-error" type="source" position={Position.Right} title={PORT_LABELS.error} />}
    </div>
  )
}
