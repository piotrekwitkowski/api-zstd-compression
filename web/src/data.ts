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
    medianMs: 147.59,
  },
  {
    setting: 'Fast 100',
    wireBytes: 1_018_742,
    ratio: 0.657636,
    medianMs: 117.04,
    compressionMs: 0.528,
  },
  {
    setting: 'Fast 50',
    wireBytes: 1_014_853,
    ratio: 0.655125,
    medianMs: 117.06,
    compressionMs: 0.554,
  },
  {
    setting: 'Fast 20',
    wireBytes: 515_012,
    ratio: 0.332459,
    medianMs: 86.69,
    compressionMs: 0.638,
  },
  {
    setting: 'Fast 10',
    wireBytes: 339_554,
    ratio: 0.219195,
    medianMs: 77.61,
    compressionMs: 0.756,
  },
  {
    setting: 'Fast 7',
    wireBytes: 273_939,
    ratio: 0.176838,
    medianMs: 70.91,
    compressionMs: 0.828,
  },
  {
    setting: 'Fast 5',
    wireBytes: 216_031,
    ratio: 0.139456,
    medianMs: 67.09,
    compressionMs: 0.861,
  },
  {
    setting: 'Fast 3',
    wireBytes: 141_848,
    ratio: 0.091568,
    medianMs: 62.11,
    compressionMs: 0.879,
  },
  {
    setting: 'Fast 2',
    wireBytes: 121_237,
    ratio: 0.078263,
    medianMs: 60.18,
    compressionMs: 0.869,
  },
  {
    setting: 'Fast 1',
    wireBytes: 95_094,
    ratio: 0.061387,
    medianMs: 57.32,
    compressionMs: 0.938,
  },
  {
    setting: 'Level 1',
    wireBytes: 63_237,
    ratio: 0.040822,
    medianMs: 56.91,
    compressionMs: 1.034,
  },
  {
    setting: 'Level 2',
    wireBytes: 64_887,
    ratio: 0.041887,
    medianMs: 56.72,
    compressionMs: 1.081,
  },
  {
    setting: 'Level 3',
    wireBytes: 63_957,
    ratio: 0.041287,
    medianMs: 55.85,
    compressionMs: 1.484,
  },
  {
    setting: 'Level 4',
    wireBytes: 63_948,
    ratio: 0.041281,
    medianMs: 55.67,
    compressionMs: 1.651,
  },
  {
    setting: 'Level 5',
    wireBytes: 58_926,
    ratio: 0.038039,
    medianMs: 58.29,
    compressionMs: 4.591,
  },
  {
    setting: 'Default',
    wireBytes: 63_957,
    ratio: 0.041287,
    medianMs: 57.22,
    compressionMs: 1.475,
  },
];
