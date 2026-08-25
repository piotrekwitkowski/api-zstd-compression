import { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AppLayout,
  Box,
  Button,
  ColumnLayout,
  Container,
  ContentLayout,
  FormField,
  Header,
  KeyValuePairs,
  Link,
  Select,
  SpaceBetween,
  StatusIndicator,
  Table,
} from '@cloudscape-design/components';
import type { SelectProps } from '@cloudscape-design/components/select';
import { bufferedBenchmark } from './data';
import { SweetSpotChart } from './SweetSpotChart';

const API_BASE =
  import.meta.env.VITE_API_BASE_URL ??
  'https://d2oyd90dr037vl.cloudfront.net';

const modeOptions: SelectProps.Option[] = [
  { label: 'Buffered JSON', value: 'buffered' },
  { label: 'Streamed JSON', value: 'streamed' },
];

const payloadOptions: SelectProps.Option[] = [
  { label: 'Small · 31 KB', value: '100' },
  { label: 'Medium · 309 KB', value: '1000' },
  { label: 'Large · 1.55 MB', value: '5000' },
];

const levelOptions: SelectProps.Option[] = [
  { label: 'Fast 100 · extreme', value: '-100' },
  { label: 'Fast 50', value: '-50' },
  { label: 'Fast 20', value: '-20' },
  { label: 'Fast 10', value: '-10' },
  { label: 'Fast 7', value: '-7' },
  { label: 'Fast 5', value: '-5' },
  { label: 'Fast 3', value: '-3' },
  { label: 'Fast 2', value: '-2' },
  { label: 'Fast 1', value: '-1' },
  { label: 'Default · level 3', value: '0' },
  { label: 'Level 1', value: '1' },
  { label: 'Level 2', value: '2' },
  { label: 'Level 3', value: '3' },
  { label: 'Level 4', value: '4' },
  { label: 'Level 5', value: '5' },
];

const compressionOptions: SelectProps.Option[] = [
  { label: 'Auto · browser negotiation', value: 'auto' },
  { label: 'Identity baseline', value: 'identity' },
];

interface ExperimentResult {
  durationMs: number;
  timeToFirstByteMs?: number;
  wireBytes?: number;
  decodedBytes: number;
  encoding: string;
  mode: string;
  level: string;
  compressionMs?: number;
  cache: string;
}

function formatBytes(value?: number): string {
  if (value === undefined || Number.isNaN(value)) {
    return 'Not reported';
  }
  if (value < 1024) {
    return `${value} B`;
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KB`;
  }
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

function numericHeader(headers: Headers, name: string): number | undefined {
  const value = headers.get(name);
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function serverCompressionMs(headers: Headers): number | undefined {
  const value = headers.get('server-timing');
  const match = value?.match(/(?:^|,)\s*zstd;dur=([0-9.]+)/);
  return match ? Number(match[1]) : undefined;
}

function resourceTiming(url: string): PerformanceResourceTiming | undefined {
  const entries = performance.getEntriesByName(url, 'resource');
  return entries.at(-1) as PerformanceResourceTiming | undefined;
}

export default function App() {
  const [mode, setMode] = useState<SelectProps.Option>(modeOptions[0]);
  const [payload, setPayload] = useState<SelectProps.Option>(payloadOptions[2]);
  const [level, setLevel] = useState<SelectProps.Option>(
    levelOptions.find((option) => option.value === '1')!,
  );
  const [compression, setCompression] = useState<SelectProps.Option>(
    compressionOptions[0],
  );
  const [loading, setLoading] = useState(false);
  const [health, setHealth] = useState<'loading' | 'ready' | 'error'>(
    'loading',
  );
  const [result, setResult] = useState<ExperimentResult>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_BASE}/health`, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) {
          throw new Error(`Health check returned HTTP ${response.status}`);
        }
        setHealth('ready');
      })
      .catch((requestError: unknown) => {
        if ((requestError as Error).name !== 'AbortError') {
          setHealth('error');
        }
      });
    return () => controller.abort();
  }, []);

  const requestUrl = useMemo(() => {
    const path = mode.value === 'streamed' ? '/streamed' : '/buffered';
    const parameters = new URLSearchParams({
      records: payload.value ?? '5000',
      text_size: '256',
    });
    if (mode.value === 'streamed') {
      parameters.set('chunk_records', '100');
    }
    if (compression.value === 'identity') {
      parameters.set('compression', 'identity');
    } else {
      parameters.set('zstd_level', level.value ?? '1');
    }
    return `${API_BASE}${path}?${parameters.toString()}`;
  }, [compression.value, level.value, mode.value, payload.value]);

  async function runExperiment() {
    setLoading(true);
    setError(undefined);
    performance.clearResourceTimings();
    const startedAt = performance.now();

    try {
      const response = await fetch(requestUrl, { cache: 'no-store' });
      const body = await response.arrayBuffer();
      const finishedAt = performance.now();

      if (!response.ok) {
        throw new Error(`Request returned HTTP ${response.status}`);
      }
      JSON.parse(new TextDecoder().decode(body));

      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const timing = resourceTiming(requestUrl);
      const contentLength = numericHeader(response.headers, 'content-length');
      const encodedBodySize =
        timing && timing.encodedBodySize > 0
          ? timing.encodedBodySize
          : undefined;

      setResult({
        durationMs: finishedAt - startedAt,
        timeToFirstByteMs:
          timing && timing.responseStart > 0
            ? timing.responseStart - timing.startTime
            : undefined,
        wireBytes: contentLength ?? encodedBodySize,
        decodedBytes: body.byteLength,
        encoding: response.headers.get('content-encoding') ?? 'identity',
        mode: response.headers.get('x-compression-mode') ?? 'passthrough',
        level: response.headers.get('x-zstd-level') ?? '—',
        compressionMs: serverCompressionMs(response.headers),
        cache: response.headers.get('x-cache') ?? 'Not reported',
      });
    } catch (requestError) {
      setResult(undefined);
      setError(
        requestError instanceof Error
          ? requestError.message
          : 'The experiment could not be completed.',
      );
    } finally {
      setLoading(false);
    }
  }

  const ratio =
    result?.wireBytes && result.decodedBytes
      ? result.wireBytes / result.decodedBytes
      : undefined;

  const healthIndicator =
    health === 'ready' ? (
      <StatusIndicator type="success">Live endpoint ready</StatusIndicator>
    ) : health === 'error' ? (
      <StatusIndicator type="error">Live endpoint unavailable</StatusIndicator>
    ) : (
      <StatusIndicator type="loading">Checking live endpoint</StatusIndicator>
    );

  return (
    <AppLayout
      navigationHide
      toolsHide
      contentType="default"
      content={
        <ContentLayout
          header={
            <div className="lab-hero">
              <div className="lab-hero__copy">
                <div className="lab-kicker">Dynamic response experiment</div>
                <h1>Dynamic zstd lab</h1>
                <p>
                  Measure what happens when a CDN forwards content negotiation
                  to a FastAPI origin running on one c7i CPU core.
                </p>
                <div className="lab-hero__status">
                  {healthIndicator}
                </div>
              </div>
              <div className="request-trace" aria-label="Request path">
                {['Browser', 'CloudFront', 'ALB', 'FastAPI'].map(
                  (node, index) => (
                    <div className="request-trace__step" key={node}>
                      <span className="request-trace__index">
                        {String(index + 1).padStart(2, '0')}
                      </span>
                      <span className="request-trace__node">{node}</span>
                      {index < 3 && (
                        <span
                          className="request-trace__line"
                          aria-hidden="true"
                        />
                      )}
                    </div>
                  ),
                )}
              </div>
            </div>
          }
        >
          <SpaceBetween size="l">
            <ColumnLayout columns={2} variant="text-grid">
              <Container
                header={
                  <Header
                    variant="h2"
                    description="Run one bounded request against the deployed API."
                  >
                    Live request
                  </Header>
                }
              >
                <SpaceBetween size="l">
                  <ColumnLayout columns={2}>
                    <FormField label="Response mode">
                      <Select
                        selectedOption={mode}
                        onChange={({ detail }) =>
                          setMode(detail.selectedOption)
                        }
                        options={modeOptions}
                      />
                    </FormField>
                    <FormField label="Payload">
                      <Select
                        selectedOption={payload}
                        onChange={({ detail }) =>
                          setPayload(detail.selectedOption)
                        }
                        options={payloadOptions}
                      />
                    </FormField>
                    <FormField label="Compression">
                      <Select
                        selectedOption={compression}
                        onChange={({ detail }) =>
                          setCompression(detail.selectedOption)
                        }
                        options={compressionOptions}
                      />
                    </FormField>
                    <FormField
                      label="libzstd setting"
                      description="Negative values are fast modes. Zero selects libzstd's default level 3."
                    >
                      <Select
                        selectedOption={level}
                        onChange={({ detail }) =>
                          setLevel(detail.selectedOption)
                        }
                        options={levelOptions}
                        disabled={compression.value === 'identity'}
                      />
                    </FormField>
                  </ColumnLayout>
                  <Button
                    variant="primary"
                    loading={loading}
                    disabled={health !== 'ready'}
                    onClick={runExperiment}
                  >
                    Run live request
                  </Button>
                  {error && (
                    <Alert type="error" header="Request failed">
                      {error}
                    </Alert>
                  )}
                </SpaceBetween>
              </Container>

              <Container
                header={
                  <Header
                    variant="h2"
                    description="Values reported by the browser and origin."
                  >
                    Latest result
                  </Header>
                }
              >
                {result ? (
                  <SpaceBetween size="m">
                    <KeyValuePairs
                      columns={3}
                      items={[
                        {
                          label: 'End-to-end',
                          value: `${result.durationMs.toFixed(2)} ms`,
                        },
                        {
                          label: 'TTFB',
                          value:
                            result.timeToFirstByteMs === undefined
                              ? 'Not reported'
                              : `${result.timeToFirstByteMs.toFixed(2)} ms`,
                        },
                        {
                          label: 'Origin compression',
                          value:
                            result.compressionMs === undefined
                              ? 'Streaming / identity'
                              : `${result.compressionMs.toFixed(3)} ms`,
                        },
                        {
                          label: 'Wire body',
                          value: formatBytes(result.wireBytes),
                        },
                        {
                          label: 'Decoded body',
                          value: formatBytes(result.decodedBytes),
                        },
                        {
                          label: 'Wire ratio',
                          value:
                            ratio === undefined
                              ? 'Not reported'
                              : `${(ratio * 100).toFixed(2)}%`,
                        },
                        {
                          label: 'Content encoding',
                          value: result.encoding,
                        },
                        {
                          label: 'Compression mode',
                          value: result.mode,
                        },
                        {
                          label: 'Returned level',
                          value: result.level,
                        },
                      ]}
                    />
                    <Box color="text-body-secondary" fontSize="body-s">
                      {result.cache}
                    </Box>
                  </SpaceBetween>
                ) : (
                  <Box
                    textAlign="center"
                    color="text-body-secondary"
                    padding={{ vertical: 'xxl' }}
                  >
                    Run a request to populate the measurements.
                  </Box>
                )}
              </Container>
            </ColumnLayout>

            <Alert type="info" header="A browser controls Accept-Encoding">
              “Auto” uses the browser’s real negotiation. The identity option is
              an explicit demo override. For repeatable command-line
              comparisons, use the benchmark script in the repository.
            </Alert>

            <Container
              header={
                <Header
                  variant="h2"
                  description="Thirty measured requests through CloudFront, after three warm-ups. Payload: 1.55 MB buffered JSON."
                  actions={
                    <Link
                      external
                      href="https://github.com/piotrekwitkowski/api-zstd-compression"
                    >
                      View source
                    </Link>
                  }
                >
                  c7i benchmark
                </Header>
              }
            >
              <SpaceBetween size="l">
                <SweetSpotChart data={bufferedBenchmark} />
                <div className="benchmark-table">
                  <div className="benchmark-table__heading">
                    <h3>Exact measurements</h3>
                    <p>
                      Median end-to-end duration and origin timing for every
                      plotted setting, plus the uncompressed baseline.
                      “Default” uses libzstd input 0, which selects its default
                      level 3.
                    </p>
                  </div>
                  <Table
                    items={bufferedBenchmark}
                    variant="embedded"
                    columnDefinitions={[
                      {
                        id: 'setting',
                        header: 'Setting',
                        cell: (item) => (
                          <span className="data-label">{item.setting}</span>
                        ),
                        sortingField: 'setting',
                      },
                      {
                        id: 'wire',
                        header: 'Wire body',
                        cell: (item) => formatBytes(item.wireBytes),
                        sortingField: 'wireBytes',
                      },
                      {
                        id: 'ratio',
                        header: 'Wire ratio',
                        cell: (item) => `${(item.ratio * 100).toFixed(2)}%`,
                        sortingField: 'ratio',
                      },
                      {
                        id: 'median',
                        header: 'Median',
                        cell: (item) => `${item.medianMs.toFixed(2)} ms`,
                        sortingField: 'medianMs',
                      },
                      {
                        id: 'compression',
                        header: 'Origin compression',
                        cell: (item) =>
                          item.compressionMs === undefined
                            ? '—'
                            : `${item.compressionMs.toFixed(3)} ms`,
                        sortingField: 'compressionMs',
                      },
                    ]}
                    empty={
                      <Box textAlign="center" color="inherit">
                        No benchmark data
                      </Box>
                    }
                  />
                </div>
              </SpaceBetween>
            </Container>

            <Container>
              <ColumnLayout columns={3} borders="vertical">
                <div>
                  <div className="lab-kicker">Buffered default</div>
                  <Box variant="h2">Level 1</Box>
                  <Box color="text-body-secondary">
                    The observed Pareto knee: near-minimum wire size without
                    the extra CPU cost of higher levels.
                  </Box>
                </div>
                <div>
                  <div className="lab-kicker">Streaming latency</div>
                  <Box variant="h2">Start with Fast 5</Box>
                  <Box color="text-body-secondary">
                    Lower first-byte delay when compressed chunks pass through
                    the CDN.
                  </Box>
                </div>
                <div>
                  <div className="lab-kicker">Important result</div>
                  <Box variant="h2">Fastest codec ≠ fastest response</Box>
                  <Box color="text-body-secondary">
                    Saving less than half a millisecond at the origin can add
                    nearly a megabyte to the transfer.
                  </Box>
                </div>
              </ColumnLayout>
            </Container>

            <footer className="lab-footer">
              <span>Independent engineering experiment.</span>
              <span>
                Results depend on payload shape, client support, and network
                conditions.
              </span>
            </footer>
          </SpaceBetween>
        </ContentLayout>
      }
    />
  );
}
