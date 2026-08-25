export interface BenchmarkRow {
  setting: string;
  wireBytes: number;
  ratio: number;
  medianMs: number;
  compressionMs?: number;
}

export const bufferedBenchmark: BenchmarkRow[] = [
  {
    setting: 'identity',
    wireBytes: 1_549_098,
    ratio: 1,
    medianMs: 106.27,
  },
  {
    setting: 'zstd -100',
    wireBytes: 1_018_742,
    ratio: 0.6576,
    medianMs: 90.95,
    compressionMs: 0.545,
  },
  {
    setting: 'zstd -5',
    wireBytes: 216_031,
    ratio: 0.1395,
    medianMs: 67.96,
    compressionMs: 0.823,
  },
  {
    setting: 'zstd -1',
    wireBytes: 95_094,
    ratio: 0.0614,
    medianMs: 60.69,
    compressionMs: 0.876,
  },
  {
    setting: 'zstd 1',
    wireBytes: 63_237,
    ratio: 0.0408,
    medianMs: 56.34,
    compressionMs: 0.957,
  },
  {
    setting: 'zstd 3',
    wireBytes: 63_957,
    ratio: 0.0413,
    medianMs: 58.22,
    compressionMs: 1.434,
  },
];
