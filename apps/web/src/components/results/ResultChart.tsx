import type { ResultSet } from '@tsmyadmin/shared'
import { useId, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button.tsx'
import { Field, Select } from '@/components/ui/Field.tsx'
import { locale } from '@/config/locale-screens.ts'
import { chartData, MAX_POINTS, numericColumns } from '@/lib/chart-data.ts'
import { parseTime } from '@/lib/chart-shapes.ts'
import { downloadBlob, downloadText, safeFilename } from '@/lib/download.ts'
import { standaloneSvg } from '@/lib/svg-export.ts'
import { svgToPng } from '@/lib/svg-png.ts'
import { ChartCategories, MAX_SERIES } from './ChartCategories.tsx'
import { ChartPie } from './ChartPie.tsx'
import { ChartXY } from './ChartXY.tsx'

const KINDS = ['bar', 'line', 'spline', 'area', 'pie', 'scatter', 'timeline'] as const
type Kind = (typeof KINDS)[number]

const t = locale.sql.chart
/**
 * phpMyAdmin's "Display chart" for one result set, as bars or lines: one column for the categories, up to six
 * numeric columns as series. Drawn from the rows on screen (the first MAX_POINTS of them); the table above holds
 * the same numbers for anyone not using the picture.
 */
export function ResultChart({ result }: { result: ResultSet }) {
  const id = useId()
  const names = result.columns.map((c) => c.name)
  // One scan of the rows per result, not per toggle of a control.
  const numeric = useMemo(() => numericColumns(result.columns.length, result.rows), [result])
  // Defaults: the first non-numeric column as categories (or the first column), the first numeric one plotted.
  const firstText = names.findIndex((_, i) => !numeric.includes(i))
  const [kind, setKind] = useState<Kind>('bar')
  const [x, setX] = useState(firstText === -1 ? 0 : firstText)
  const svgRef = useRef<SVGSVGElement>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  // A timeline needs a column of dates; a scatter plot, one of numbers. The other kinds take any column as categories.
  const dates = useMemo(
    () =>
      names.flatMap((_, i) =>
        result.rows.some((r) => r[i] !== null && r[i] !== undefined) &&
        result.rows.every((r) => r[i] === null || (typeof r[i] === 'string' && parseTime(r[i] as string) !== null))
          ? [i]
          : []
      ),
    [result, names]
  )
  const [ys, setYs] = useState<number[]>(() => numeric.filter((c) => c !== x).slice(0, 1))

  if (numeric.length === 0) return <p className="text-sm text-ink-sub">{t.noNumbers}</p>
  const xChoices = kind === 'scatter' ? numeric : kind === 'timeline' ? dates : names.map((_, i) => i)
  const xNow = xChoices.includes(x) ? x : (xChoices[0] ?? x)
  const plotted = ys.filter((c) => c !== xNow)
  const { labels, series, clipped } = chartData(result.rows, xNow, plotted)
  const file = (extension: string) => safeFilename(`${names[xNow] ?? 'chart'}_${kind}`, extension)
  const save = async (format: 'svg' | 'png') => {
    const svg = svgRef.current
    if (!svg) return setSaveFailed(true)
    const { text, width: w, height: h } = standaloneSvg(svg, pageBackground())
    if (format === 'svg') return downloadText(file('svg'), text, 'image/svg+xml')
    try {
      setSaveFailed(false)
      downloadBlob(file('png'), await svgToPng(text, w, h))
    } catch {
      setSaveFailed(true)
    }
  }
  const drawable = series.length > 0 && (kind !== 'scatter' && kind !== 'timeline' ? true : xChoices.length > 0)

  return (
    <div className="space-y-2 rounded border border-line bg-surface p-3">
      <div className="flex flex-wrap items-end gap-4 text-sm">
        <Field id={`${id}-kind`} label={t.kind}>
          <Select id={`${id}-kind`} value={kind} onChange={(e) => setKind(e.target.value as Kind)} className="w-36">
            {KINDS.map((k) => (
              <option key={k} value={k}>
                {t.kinds[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field id={`${id}-x`} label={kind === 'scatter' || kind === 'timeline' ? t.xAxis : t.x}>
          <Select id={`${id}-x`} value={xNow} onChange={(e) => setX(Number(e.target.value))} className="w-48">
            {xChoices.map((i) => (
              <option key={`${names[i]}-${i}`} value={i}>
                {names[i]}
              </option>
            ))}
          </Select>
        </Field>
        <fieldset className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <legend className="mb-1 text-xs font-medium text-ink-sub">{t.y}</legend>
          {numeric.map((c) => (
            <label key={c} className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={ys.includes(c)}
                disabled={c === xNow || (!ys.includes(c) && plotted.length >= MAX_SERIES)}
                onChange={(e) => setYs((prev) => (e.target.checked ? [...prev, c] : prev.filter((v) => v !== c)))}
              />
              {names[c]}
            </label>
          ))}
        </fieldset>
        {drawable ? (
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => void save('svg')}>
              {t.saveSvg}
            </Button>
            <Button size="sm" onClick={() => void save('png')}>
              {t.savePng}
            </Button>
          </div>
        ) : null}
      </div>
      {saveFailed ? (
        <p role="alert" className="text-xs text-red-800 dark:text-red-200">
          {t.saveFailed}
        </p>
      ) : null}
      {kind === 'pie' ? <p className="text-xs text-ink-sub">{t.pieNote}</p> : null}
      {clipped ? <p className="text-xs text-ink-sub">{t.clipped(MAX_POINTS)}</p> : null}
      {xChoices.length === 0 ? (
        <p className="text-sm text-ink-sub">{kind === 'timeline' ? t.noDates : t.noNumbers}</p>
      ) : series.length === 0 ? (
        <p className="text-sm text-ink-sub">{t.chooseSeries}</p>
      ) : kind === 'pie' ? (
        <ChartPie labels={labels} values={series[0]?.values ?? []} svgRef={svgRef} />
      ) : kind === 'scatter' || kind === 'timeline' ? (
        <ChartXY kind={kind} rows={result.rows} x={xNow} ys={plotted} names={names} svgRef={svgRef} />
      ) : (
        <ChartCategories
          kind={kind}
          labels={labels}
          series={series}
          names={names}
          xName={names[xNow] ?? ''}
          svgRef={svgRef}
        />
      )}
    </div>
  )
}

/** The page's own background, so a saved chart reads the same as on screen (a transparent body falls back on the theme). */
function pageBackground(): string {
  const set = getComputedStyle(document.body).backgroundColor
  if (set && set !== 'transparent' && !/rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(set)) return set
  return document.documentElement.classList.contains('dark') ? '#18181b' : '#ffffff'
}
