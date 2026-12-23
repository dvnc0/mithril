import type { BotConfig } from '../shared/bot.ts'
import { DAY_NAMES, nextTime, Schedule } from '../shared/schedule.ts'
import { Field, NumberField } from './ui.tsx'

type Props = { config: BotConfig; onChange: (schedule: Schedule | null) => void }

export function ScheduleFields({ config, onChange }: Props) {
  const { schedule } = config
  const valid = schedule?.type === 'times' && Schedule.safeParse(schedule).success
  return (
    <div className="stack">
      <Field label="Run by itself" hint="Only while Mithril is open. If the bot is busy at that time, the run is skipped.">
        <select
          value={schedule?.type ?? 'off'}
          onChange={(event) => {
            const task = schedule?.task ?? ''
            if (event.target.value === 'times') onChange({ type: 'times', at: '09:00', days: [1, 2, 3, 4, 5], task })
            else onChange(event.target.value === 'interval' ? { type: 'interval', minutes: 60, task } : null)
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
      {valid && <p className="hint">Next run: {nextTime(schedule, new Date()).toLocaleString()}</p>}
    </div>
  )
}
