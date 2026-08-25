import type { BenchmarkRow } from './data';

interface SweetSpotChartProps {
  data: BenchmarkRow[];
}

const width = 820;
const height = 440;
const margin = { top: 34, right: 34, bottom: 66, left: 76 };
const plotWidth = width - margin.left - margin.right;
const plotHeight = height - margin.top - margin.bottom;
const yMax = 1;
const yTicks = [0, 0.2, 0.4, 0.6, 0.8, 1];

const labelOffsets: Record<
  string,
  { x: number; y: number; anchor?: 'start' | 'middle' | 'end' }
> = {
  'Fast 100': { x: 12, y: -10 },
  'Fast 20': { x: 12, y: -11 },
  'Fast 5': { x: 12, y: -11 },
  'Fast 1': { x: -12, y: 22, anchor: 'end' },
  'Level 5': { x: -12, y: -12, anchor: 'end' },
};

function niceAxisMaximum(value: number): number {
  if (value <= 0) {
    return 1;
  }
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;
  const rounded =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return rounded * magnitude;
}

function ticksFor(maximum: number, intervals = 5): number[] {
  return Array.from(
    { length: intervals + 1 },
    (_, index) => (maximum / intervals) * index,
  );
}

function formatTick(value: number, step: number): string {
  if (step >= 1) {
    return value.toFixed(0);
  }
  if (step >= 0.1) {
    return value.toFixed(1);
  }
  return value.toFixed(2);
}

export function SweetSpotChart({ data }: SweetSpotChartProps) {
  const compressed = data.filter(
    (row): row is BenchmarkRow & { compressionMs: number } =>
      row.compressionMs !== undefined,
  );
  const identity = data.find((row) => row.setting === 'identity');
  const sweetSpot = compressed.find((row) => row.setting === 'Level 1');
  const xMax = niceAxisMaximum(
    Math.max(...compressed.map((row) => row.compressionMs)),
  );
  const xTicks = ticksFor(xMax);
  const xStep = xTicks[1] ?? xMax;
  const xPosition = (value: number) =>
    margin.left + (value / xMax) * plotWidth;
  const yPosition = (value: number) =>
    margin.top + ((yMax - value) / yMax) * plotHeight;
  const connectedMeasurements = compressed.filter(
    (row) => row.setting !== 'Default',
  );
  const renderedMeasurements = sweetSpot
    ? [
        ...compressed.filter((row) => row.setting !== sweetSpot.setting),
        sweetSpot,
      ]
    : compressed;
  const path = connectedMeasurements
    .map(
      (row) =>
        `${xPosition(row.compressionMs)},${yPosition(row.ratio)}`,
    )
    .join(' ');
  const sweetSpotX = sweetSpot ? xPosition(sweetSpot.compressionMs) : 0;
  const sweetSpotY = sweetSpot ? yPosition(sweetSpot.ratio) : 0;
  const annotationWidth = 210;
  const annotationHeight = 50;
  const annotationX = Math.min(
    width - margin.right - annotationWidth - 12,
    sweetSpotX + 86,
  );
  const annotationY = Math.max(
    margin.top + 14,
    sweetSpotY - annotationHeight - 78,
  );

  return (
    <figure className="sweet-spot-chart">
      <div className="sweet-spot-chart__heading">
        <div>
          <div className="lab-kicker">Observed trade-off</div>
          <h3>Compression cost against bytes on the wire</h3>
          <p>
            Both axes start at zero, and the identity response fixes the wire
            scale at 100%. The path connects sampled fast and numbered levels
            without smoothing.
          </p>
        </div>
      </div>

      <div className="sweet-spot-chart__scroll-hint" aria-hidden="true">
        Scroll to compare all settings →
      </div>
      <div
        className="sweet-spot-chart__scroll"
        role="region"
        aria-label="Scrollable compression trade-off chart"
        tabIndex={0}
      >
        <svg
          className="sweet-spot-chart__svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-labelledby="sweet-spot-title sweet-spot-description"
        >
          <title id="sweet-spot-title">
            Origin compression time compared with wire ratio
          </title>
          <desc id="sweet-spot-description">
            Scatter plot of {compressed.length} measured zstd configurations
            on axes that start at zero. The identity response establishes the
            100 percent wire baseline at {identity?.medianMs.toFixed(2)}{' '}
            milliseconds median response time. Level 1 is the observed Pareto
            knee at {sweetSpot?.compressionMs.toFixed(3)} milliseconds of
            origin compression and{' '}
            {((sweetSpot?.ratio ?? 0) * 100).toFixed(2)} percent wire ratio.
          </desc>

          <rect
            className="sweet-spot-chart__plot"
            x={margin.left}
            y={margin.top}
            width={plotWidth}
            height={plotHeight}
            rx="8"
          />

          {yTicks.map((tick) => {
            const y = yPosition(tick);
            return (
              <g key={`y-${tick}`}>
                <line
                  className="sweet-spot-chart__grid"
                  x1={margin.left}
                  x2={width - margin.right}
                  y1={y}
                  y2={y}
                />
                <text
                  className="sweet-spot-chart__tick"
                  x={margin.left - 13}
                  y={y + 4}
                  textAnchor="end"
                >
                  {(tick * 100).toFixed(0)}%
                </text>
              </g>
            );
          })}

          {xTicks.map((tick) => {
            const x = xPosition(tick);
            return (
              <g key={`x-${tick}`}>
                <line
                  className="sweet-spot-chart__grid"
                  x1={x}
                  x2={x}
                  y1={margin.top}
                  y2={height - margin.bottom}
                />
                <text
                  className="sweet-spot-chart__tick"
                  x={x}
                  y={height - margin.bottom + 25}
                  textAnchor="middle"
                >
                  {formatTick(tick, xStep)}
                </text>
              </g>
            );
          })}

          {identity && (
            <g
              className="sweet-spot-chart__identity"
              transform={`translate(${margin.left + 14} ${margin.top + 12})`}
              aria-hidden="true"
            >
              <rect width="246" height="48" rx="7" />
              <text x="12" y="20">Identity baseline · 100% wire</text>
              <text
                className="sweet-spot-chart__identity-detail"
                x="12"
                y="37"
              >
                {identity.medianMs.toFixed(2)} ms median · no compression
              </text>
            </g>
          )}

          <text
            className="sweet-spot-chart__axis-label"
            x={margin.left + plotWidth / 2}
            y={height - 15}
            textAnchor="middle"
          >
            Origin compression time (ms)
          </text>
          <text
            className="sweet-spot-chart__axis-label"
            x="18"
            y={margin.top + plotHeight / 2}
            textAnchor="middle"
            transform={`rotate(-90 18 ${margin.top + plotHeight / 2})`}
          >
            Wire ratio
          </text>

          <polyline
            className="sweet-spot-chart__path"
            points={path}
            aria-hidden="true"
          />

          {sweetSpot && (
            <path
              className="sweet-spot-chart__annotation-line"
              d={`M ${annotationX} ${
                annotationY + annotationHeight / 2
              } L ${sweetSpotX} ${sweetSpotY}`}
              aria-hidden="true"
            />
          )}

          {renderedMeasurements.map((row) => {
            const x = xPosition(row.compressionMs);
            const y = yPosition(row.ratio);
            const isFast = row.setting.startsWith('Fast');
            const isSweetSpot = row.setting === sweetSpot?.setting;
            const offset = labelOffsets[row.setting];
            const details = `${row.setting}: ${row.compressionMs.toFixed(
              3,
            )} milliseconds compression, ${(row.ratio * 100).toFixed(
              2,
            )} percent wire ratio, ${row.medianMs.toFixed(
              2,
            )} milliseconds median response time`;

            return (
              <g
                className="sweet-spot-chart__point"
                key={row.setting}
                tabIndex={0}
                role="graphics-symbol"
                aria-label={details}
              >
                <title>{details}</title>
                {isSweetSpot && (
                  <circle
                    className="sweet-spot-chart__halo"
                    cx={x}
                    cy={y}
                    r="11"
                    aria-hidden="true"
                  />
                )}
                {isFast ? (
                  <circle
                    className="sweet-spot-chart__mark sweet-spot-chart__mark--fast"
                    cx={x}
                    cy={y}
                    r="4.5"
                    aria-hidden="true"
                  />
                ) : (
                  <rect
                    className="sweet-spot-chart__mark sweet-spot-chart__mark--level"
                    x={x - 4}
                    y={y - 4}
                    width="8"
                    height="8"
                    transform={`rotate(45 ${x} ${y})`}
                    aria-hidden="true"
                  />
                )}
                {offset && (
                  <text
                    className="sweet-spot-chart__point-label"
                    x={x + offset.x}
                    y={y + offset.y}
                    textAnchor={offset.anchor ?? 'start'}
                    aria-hidden="true"
                  >
                    {row.setting}
                  </text>
                )}
                {isSweetSpot && (
                  <text
                    className="sweet-spot-chart__point-label sweet-spot-chart__point-label--highlight"
                    x={x + 14}
                    y={y - 13}
                    aria-hidden="true"
                  >
                    Level 1
                  </text>
                )}
              </g>
            );
          })}

          {sweetSpot && (
            <g
              className="sweet-spot-chart__annotation"
              transform={`translate(${annotationX} ${annotationY})`}
              aria-hidden="true"
            >
              <rect
                width={annotationWidth}
                height={annotationHeight}
                rx="7"
              />
              <text x="12" y="20">Observed Pareto knee</text>
              <text
                className="sweet-spot-chart__annotation-detail"
                x="12"
                y="38"
              >
                Level 1 · {(sweetSpot.ratio * 100).toFixed(2)}% wire ·{' '}
                {sweetSpot.compressionMs.toFixed(3)} ms
              </text>
            </g>
          )}
        </svg>
      </div>

      <div className="sweet-spot-chart__legend" aria-label="Chart legend">
        <span>
          <i className="sweet-spot-chart__legend-circle" aria-hidden="true" />
          Fast mode
        </span>
        <span>
          <i className="sweet-spot-chart__legend-diamond" aria-hidden="true" />
          Regular level
        </span>
        <span>
          <i className="sweet-spot-chart__legend-halo" aria-hidden="true" />
          Observed Pareto knee
        </span>
      </div>

      <ul className="visually-hidden">
        {compressed.map((row) => (
          <li key={row.setting}>
            {row.setting}: {row.compressionMs.toFixed(3)} ms origin
            compression, {(row.ratio * 100).toFixed(2)}% wire ratio,{' '}
            {row.medianMs.toFixed(2)} ms median response.
          </li>
        ))}
      </ul>
    </figure>
  );
}
