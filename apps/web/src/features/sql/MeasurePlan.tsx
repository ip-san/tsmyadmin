import { ANALYZE_TIMEOUT_DEFAULT_MS } from '@tsmyadmin/shared'
import { useLayoutEffect, useRef } from 'react'
import { Button } from '@/components/ui/Button.tsx'
import { ErrorBox } from '@/components/ui/Feedback.tsx'
import { Select } from '@/components/ui/Field.tsx'
import { locale } from '@/config/locale-screens.ts'
import { MEASURE_RUNS, type MeasureRuns, summarizeRuns } from './plan-runs.ts'
import type { MeasuredPlan } from './use-measured-plan.ts'

const t = locale.plan

/** What the measuring is doing, or came to: said as it changes. */
function measureStatus({ step, result, stopping, stopped, progress, times: ran }: MeasuredPlan): string {
  if (stopping) return t.measureStopping
  if (step === 'running') return progress ? t.measuringOf(progress.at, progress.of) : t.measuring
  if (stopped) return t.measureStopped
  const times = summarizeRuns(ran)
  if (times && times.count > 1)
    return t.measuredRuns(times.count, t.duration(times.median), t.duration(times.min), t.duration(times.max))
  if (!result) return ''
  const ms = result.measured?.ms ?? null
  return t.measured(ms === null ? null : t.duration(ms))
}

/**
 * "Run and measure": asks first, since it runs the statement on the server (a read only, rolled back, stopped after
 * the time limit), then runs it once. What it is doing is there from the start (empty) and said as it changes. The
 * focus goes to the run button when asked, and back to this one when the question closes, so it is never lost.
 */
export function MeasurePlan({
  measure,
  runs,
  onRuns,
}: {
  measure: MeasuredPlan
  /** How many times in a row it is measured (the run after an index is tried too, so the two compare). */
  runs: MeasureRuns
  onRuns: (runs: MeasureRuns) => void
}) {
  const { step, error, stopping } = measure
  const opener = useRef<HTMLButtonElement>(null)
  const runner = useRef<HTMLButtonElement>(null)
  const was = useRef(step)
  // Before the browser paints: the run button the focus was on is gone in the same commit, so the focus never rests
  // on the page.
  useLayoutEffect(() => {
    if (step === 'confirming') runner.current?.focus()
    else if (step === 'idle' && was.current !== 'idle') opener.current?.focus()
    was.current = step
  }, [step])
  const said = measureStatus(measure)
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={opener}
          size="sm"
          title={t.measureHint}
          aria-disabled={step === 'running' || undefined}
          aria-expanded={step !== 'idle'}
          onClick={measure.ask}
        >
          {t.measure}
        </Button>
        <label className="flex items-center gap-1 text-xs text-ink-sub" title={t.measureRunsHint}>
          {t.measureRuns}
          <Select
            value={String(runs)}
            disabled={step === 'running'}
            onChange={(e) => onRuns(Number(e.target.value) as MeasureRuns)}
            className="w-auto py-1"
          >
            {MEASURE_RUNS.map((n) => (
              <option key={n} value={n}>
                {t.runsOption(n)}
              </option>
            ))}
          </Select>
        </label>
        <span role="status" className="text-xs text-ink-sub empty:sr-only">
          {said}
        </span>
      </div>
      {step === 'idle' ? null : (
        <fieldset aria-label={t.measureGroup} className="space-y-2 rounded border border-line p-2 text-xs">
          <p className="text-ink">{t.measureConfirm(ANALYZE_TIMEOUT_DEFAULT_MS / 1000, runs)}</p>
          <div className="flex gap-2">
            <Button
              ref={runner}
              size="sm"
              variant="primary"
              aria-disabled={step === 'running' || undefined}
              onClick={() => void measure.run()}
            >
              {t.measureRun}
            </Button>
            {/* While it runs, the same button stops the run (the server's cancel). */}
            <Button size="sm" aria-disabled={stopping || undefined} onClick={measure.cancel}>
              {t.measureCancel}
            </Button>
          </div>
        </fieldset>
      )}
      {error ? <ErrorBox error={error} /> : null}
    </div>
  )
}
