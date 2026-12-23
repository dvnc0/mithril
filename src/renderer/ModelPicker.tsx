import { useEffect, useId, useRef, useState } from 'react'
import { errorMessage } from '../shared/errors.ts'
import { call } from './api.ts'

type Props = { label: string; providerId: string; value: string; onChange: (modelId: string) => void }

/** A searchable list of the provider's models. Any other model name can still be typed. */
export function ModelPicker({ label, providerId, value, onChange }: Props) {
  const [models, setModels] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  /** Null until the user types, so opening the list shows every model and not just matches for the current one. */
  const [query, setQuery] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const list = useRef<HTMLUListElement>(null)
  const listId = useId()

  useEffect(() => {
    setModels(null)
    setError(null)
  }, [providerId])

  const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  const matches = (models ?? []).filter((model) => words.every((word) => model.toLowerCase().includes(word)))

  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  const show = () => {
    if (open || !providerId) return
    setOpen(true)
    setQuery(null)
    setActive(Math.max(models?.indexOf(value) ?? 0, 0))
    if (models) return
    call('providers:models', providerId).then(
      (loaded) => {
        const ids = loaded.map(({ id }) => id)
        setModels(ids)
        setError(null)
        setActive(Math.max(ids.indexOf(value), 0))
      },
      (failure: unknown) => setError(errorMessage(failure)),
    )
  }
  const choose = (model: string) => {
    onChange(model)
    setOpen(false)
    setQuery(null)
  }

  const summary = !models
    ? 'Loading models…'
    : words.length > 0
      ? `${matches.length} of ${models.length} models match`
      : `${models.length} models`

  return (
    <div className="picker" onBlur={(event) => !event.currentTarget.contains(event.relatedTarget) && setOpen(false)}>
      <input
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder={providerId ? 'Search models' : 'Choose a provider first'}
        value={value}
        onClick={show}
        onFocus={(event) => event.currentTarget.select()}
        onChange={(event) => {
          show()
          onChange(event.target.value)
          setQuery(event.target.value)
          setActive(0)
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault()
            if (!open) return show()
            const step = event.key === 'ArrowDown' ? 1 : -1
            setActive((index) => Math.min(Math.max(index + step, 0), matches.length - 1))
          } else if (event.key === 'Enter' && open) {
            event.preventDefault()
            const model = matches[active]
            if (model) choose(model)
            else setOpen(false)
          } else if (event.key === 'Escape') setOpen(false)
        }}
      />
      {open && (
        <div className="picker-popup">
          <p className={error ? 'error' : 'hint'} role="status">
            {error ? `${error}. You can still type a model name.` : summary}
          </p>
          <ul id={listId} ref={list} role="listbox" aria-label="Models">
            {matches.map((model, index) => (
              <li
                key={model}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                onMouseDown={(event) => {
                  event.preventDefault()
                  choose(model)
                }}
              >
                {model}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
