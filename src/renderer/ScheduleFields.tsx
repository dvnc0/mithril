import type { BotConfig } from '../shared/bot.ts'
import { DAY_NAMES, nextTime, Schedule } from '../shared/schedule.ts'
import { Field, NumberField } from './ui.tsx'

type Props = { config: BotConfig; onChange: (schedule: Schedule | null) => void }

export function ScheduleFields({ config, onChange }: Props) {
  const { schedule } = config
  const valid = schedule?.type === 'times' && Schedule.safeParse(schedule).success
  return (
    <div className="stack">
      <Field label="Run by itself" hint="Mithril has to be running. Preferences has a setting that keeps it running in the background.">
        <select
          value={schedule?.type ?? 'off'}
          onChange={(event) => {
            const { task = '', catchUp = false, retries = 0 } = schedule ?? {}
            if (event.target.value === 'times') onChange({ type: 'times', at: '09:00', days: [1, 2, 3, 4, 5], task, catchUp, retries })
            else onChange(event.target.value === 'interval' ? { type: 'interval', minutes: 60, task, catchUp, retries } : null)
          }}
        >
          <option value="off">Off</option>
          <option value="times">At a time of day</option>
          <option value="interval">Again and again</option>
        </select>
      </Field>
      {schedule?.type === 'interval' && <NumberField label="Minutes between runs" value={schedule.minutes} step={1} onChange={(minutes) => onChange({ ...schedule, minutes })} />}
      {schedule?.type === 'times' && (
        <div className="row">
          <Field label="Time">
            <input type="time" value={schedule.at} onChange={(event) => onChange({ ...schedule, at: event.target.value })} />
          </Field>
          <div className="field" role="group" aria-label="Days">
            <span className="field-label">Days</span>
            <div className="days">
              {DAY_NAMES.map((name, day) => (
                <label key={name}>
                  <input
                    type="checkbox"
                    checked={schedule.days.includes(day)}
                    onChange={(event) => onChange({ ...schedule, days: event.target.checked ? [...schedule.days, day] : schedule.days.filter((other) => other !== day) })}
                  />
                  {name}
                </label>
              ))}
            </div>
          </div>
        </div>
      )}
      {schedule && (
        <Field label={config.kind === 'workflow' ? 'Input for scheduled runs' : 'Task for scheduled runs'}>
          <textarea rows={3} value={schedule.task} onChange={(event) => onChange({ ...schedule, task: event.target.value })} />
        </Field>
      )}
      {schedule && (
        <div className="row">
          <Field label="If a run is missed" hint="Because Mithril was closed or the bot was busy">
            <select value={schedule.catchUp ? 'late' : 'skip'} onChange={(event) => onChange({ ...schedule, catchUp: event.target.value === 'late' })}>
              <option value="skip">Skip it</option>
              <option value="late">Run once as soon as possible</option>
            </select>
          </Field>
          <RetriesField retries={schedule.retries} onChange={(retries) => onChange({ ...schedule, retries })} />
        </div>
      )}
      {valid && <p className="hint">Next run: {nextTime(schedule, new Date()).toLocaleString()}</p>}
    </div>
  )
}

export function RetriesField({ retries, onChange }: { retries: number; onChange: (retries: number) => void }) {
  return (
    <Field label="If a run fails" hint="A new try starts over, so anything the bot already did may happen twice">
      <select value={retries} onChange={(event) => onChange(Number(event.target.value))}>
        <option value={0}>Tell me</option>
        <option value={1}>Try once more, then tell me</option>
        <option value={2}>Try twice more, then tell me</option>
        <option value={3}>Try three times more, then tell me</option>
      </select>
    </Field>
  )
}
