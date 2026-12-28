import type { RefObject } from 'react'
import { numberLocale } from '@/config/locale.ts'
import { locale } from '@/config/locale-screens.ts'
import { type chartData, niceScale } from '@/lib/chart-data.ts'
import { layoutLegend } from '@/lib/chart-legend.ts'
import { areaPath, type Pt, polylinePath, splinePath } from '@/lib/chart-shapes.ts'
import { ChartLegend } from './ChartLegend.tsx'

const t = locale.sql.chart
/**
 * Series colours in order (tokens in index.css, contrast-checked against the surface). Written out in full: Tailwind
 * only generates classes it finds as literal strings.
 */
const FILL = ['fill-chart-1', 'fill-chart-2', 'fill-chart-3', 'fill-chart-4', 'fill-chart-5', 'fill-chart-6']
const STROKE = [
  'stroke-chart-1',
  'stroke-chart-2',
  'stroke-chart-3',
  'stroke-chart-4',
  'stroke-chart-5',
  'stroke-chart-6',
]
export const MAX_SERIES = FILL.length
const HEIGHT = 280
const LEFT = 64
const TOP = 12
const BOTTOM = 96
/** Characters of a category label shown; wide (CJK) text at this length still fits under the axis when rotated. */
const LABEL_CHARS = 10
const MIN_STEP = 18

/** Numbers by category, as bars, lines, smoothed lines or areas: one mark (or line) per series, on one shared scale. */
export function ChartCategories({
  kind,
  labels,
  series,
  names,
  xName,
  svgRef,
}: {
  kind: 'bar' | 'line' | 'spline' | 'area'
  labels: ReturnType<typeof chartData>['labels']
  series: ReturnType<typeof chartData>['series']
  /** The column names of the result, by position. */
  names: readonly string[]
  /** The name of the column the categories come from. */
  xName: string
  svgRef: RefObject<SVGSVGElement | null>
}) {
  const scale = niceScale(series.flatMap((s) => s.values.filter((v): v is number => v !== null)))
  const step = Math.max(MIN_STEP, Math.min(64, 720 / Math.max(labels.length, 1)))
  // Room for the widest tick label (large sums print many digits).
  const left = Math.max(LEFT, 12 + 6 * Math.max(...scale.ticks.map((tick) => tick.toLocaleString(numberLocale).length)))
  const width = left + labels.length * step + 16
  const plotHeight = HEIGHT - TOP - BOTTOM
  const y = (v: number) => TOP + plotHeight - ((v - scale.min) / (scale.max - scale.min)) * plotHeight
  const labelEvery = Math.ceil(labels.length / 60)
  const barWidth = (step * 0.8) / Math.max(series.length, 1)
  const at = (i: number) => left + i * step + step / 2
  // Inside the SVG, under the plot, so a saved file carries it.
  const legend = layoutLegend(
    series.map((s) => names[s.column] ?? ''),
    Math.max(width - left, 200)
  )
  const pointsOf = (values: readonly (number | null)[]): (Pt | null)[] =>
    values.map((v, i) => (v === null ? null : ([at(i), y(v)] as Pt)))
  return (
    <figure className="overflow-x-auto">
      <figcaption className="sr-only">
        {t.caption(xName, series.map((s) => names[s.column] ?? '').join(', '))}
      </figcaption>
      <svg ref={svgRef} width={width} height={HEIGHT + legend.height} aria-hidden className="text-ink-sub">
        {scale.ticks.map((tick) => (
          <g key={tick}>
            <line x1={left} x2={width - 8} y1={y(tick)} y2={y(tick)} className="stroke-line" />
            <text x={left - 6} y={y(tick) + 4} textAnchor="end" className="fill-ink-sub text-[10px]">
              {tick.toLocaleString(numberLocale)}
            </text>
          </g>
        ))}
        <line x1={left} x2={width - 8} y1={y(0)} y2={y(0)} className="stroke-line-strong" />
        {labels.map((label, i) =>
          i % labelEvery === 0 ? (
            <text
              key={i}
              transform={`translate(${left + i * step + step / 2} ${HEIGHT - BOTTOM + 12}) rotate(-45)`}
              textAnchor="end"
              className="fill-ink-sub text-[10px]"
            >
              {short(label)}
            </text>
          ) : null
        )}
        {series.map((s, si) =>
          kind === 'bar' ? (
            <g key={s.column} className={FILL[si]}>
              {s.values.map((v, i) =>
                v === null ? null : (
                  <rect
                    key={i}
                    data-series={names[s.column]}
                    x={left + i * step + step * 0.1 + si * barWidth}
                    y={Math.min(y(v), y(0))}
                    width={Math.max(barWidth - 1, 1)}
                    height={Math.abs(y(0) - y(v))}
                  />
                )
              )}
            </g>
          ) : (
            <g key={s.column}>
              {kind === 'area' ? (
                <path d={areaPath(pointsOf(s.values), y(0))} className={FILL[si]} fillOpacity={0.25} />
              ) : null}
              <path
                data-series={names[s.column]}
                d={kind === 'spline' ? splinePath(pointsOf(s.values)) : polylinePath(pointsOf(s.values))}
                className={`fill-none ${STROKE[si]}`}
                strokeWidth={2}
              />
            </g>
          )
        )}
        <ChartLegend items={legend.items} x={left} y={HEIGHT} />
      </svg>
    </figure>
  )
}

/** A category label cut to LABEL_CHARS characters (by code point, so no surrogate pair is split). */
function short(label: string): string {
  const chars = Array.from(label)
  return chars.length > LABEL_CHARS ? `${chars.slice(0, LABEL_CHARS - 1).join('')}…` : label
}
