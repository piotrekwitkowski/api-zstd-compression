# FastAPI zstd compression behind CloudFront

Live demo: https://piotrekwitkowski.github.io/api-zstd-compression/

This demo measures transparent zstd compression for dynamic API responses:

```text
client -> CloudFront -> public ALB -> ECS service -> c7 EC2 -> FastAPI
```

CloudFront caching and automatic gzip/Brotli compression are disabled.
CloudFront does not permit `Accept-Encoding` in a narrow origin header
allow-list, so the stack uses the managed all-viewer-headers-except-`Host`
policy. This forwards the original `Accept-Encoding` value to FastAPI, which
negotiates `zstd` and returns `Content-Encoding: zstd`.

The same Python container and ASGI middleware can be moved to EKS after the
experiment.

## What it exercises

- `/buffered` builds a complete JSON response before the middleware compresses
  it. The compressed response has an accurate `Content-Length`.
- `/streamed` emits JSON incrementally. Each application chunk is compressed
  and flushed through one zstd frame without buffering the complete response.
- `/passthrough` returns `application/octet-stream`, which is not compressed.
- `/already-compressed` verifies that the middleware does not double-compress.
- `/health` is below the compression threshold and is used by ECS and ALB.

Compression logs include the input and output sizes, compression ratio,
compression CPU time, and effective compression throughput.

For this benchmark deployment only, the allow-listed `X-Zstd-Level` request
header can select fast modes from `-100` through `-1`; `0` for libzstd's
default level `3`; or regular levels from `1` through `5`. The exact sampled
values are defined in the CDK stack. Requests for other settings fall back to
the configured application default. Remove `ZSTD_ALLOWED_LEVEL_OVERRIDES`
when adapting the middleware for production.

These values are libzstd encoder controls, not part of the zstd wire format.
In the command-line tool, API level `-5` corresponds to `--fast=5`; `zstd -5`
instead means regular positive level `5`.

## Prerequisites

- Node.js 22 or newer
- Python 3.11 or newer
- Docker
- AWS credentials for a CDK-bootstrapped account

## Install and test

```bash
npm install
npm run setup:python
npm run build
npm test
npm run test:app
npm run synth
```

## Deploy

The default is one `c7i.large` EC2 instance, one ECS task, one Uvicorn worker,
and a one-vCPU (`cpu: 1024`) container allocation:

```bash
npm run deploy
```

To use Graviton:

```bash
npx cdk deploy \
  -c instanceType=c7g.large \
  -c cpuArchitecture=arm64
```

Other useful context values are:

```bash
npx cdk deploy \
  -c desiredCount=1 \
  -c zstdLevel=1
```

The stack outputs both the CloudFront URL and the direct ALB URL. The ALB URL
is intentionally public so origin and CloudFront performance can be compared;
that should be restricted before adapting the stack for production.

## Verify content negotiation

```bash
curl -sS -D - -o /dev/null \
  -H 'Accept-Encoding: zstd' \
  'https://DISTRIBUTION/buffered?records=5000&text_size=256'

curl -sS -D - -o /dev/null \
  -H 'Accept-Encoding: identity' \
  'https://DISTRIBUTION/buffered?records=5000&text_size=256'
```

The first response should contain:

```text
content-encoding: zstd
x-compression-mode: buffered
vary: Accept-Encoding
```

For a streamed response:

```bash
curl --no-buffer --raw \
  -H 'Accept-Encoding: zstd' \
  'https://DISTRIBUTION/streamed?records=5000&text_size=256&chunk_records=100' \
  -o /dev/null
```

## Benchmark

After running `npm run setup:python`:

```bash
npm run benchmark -- \
  'https://DISTRIBUTION' \
  --path '/buffered?records=10000&text_size=512' \
  --runs 10 \
  --zstd-levels=-100,-50,-20,-10,-7,-5,-3,-2,-1,0,1,2,3,4,5

npm run benchmark -- \
  'https://DISTRIBUTION' \
  --path '/streamed?records=10000&text_size=512&chunk_records=100' \
  --runs 10
```

Run the same commands against the ALB output to separate CloudFront latency
from application compression cost. For one-core compression throughput, use
the `throughput_mib_s` value in the ECS application logs; the client-side
number also includes JSON generation, network, ALB, and CloudFront.

The benchmark performs two warm-up requests per configuration by default and
reports median and p95 end-to-end latency, TTFB, compression ratio, and
buffered origin compression time.

## Buffered benchmark result

On 2026-08-25, a single one-vCPU task on `c7i.large` produced this result
through CloudFront for a 1.55 MB buffered JSON response:

| Setting | Wire bytes | Median | Origin compression |
| --- | ---: | ---: | ---: |
| identity | 1,549,098 | 147.59 ms | - |
| Fast 100 (`-100`) | 1,018,742 | 117.04 ms | 0.528 ms |
| Fast 50 (`-50`) | 1,014,853 | 117.06 ms | 0.554 ms |
| Fast 20 (`-20`) | 515,012 | 86.69 ms | 0.638 ms |
| Fast 10 (`-10`) | 339,554 | 77.61 ms | 0.756 ms |
| Fast 7 (`-7`) | 273,939 | 70.91 ms | 0.828 ms |
| Fast 5 (`-5`) | 216,031 | 67.09 ms | 0.861 ms |
| Fast 3 (`-3`) | 141,848 | 62.11 ms | 0.879 ms |
| Fast 2 (`-2`) | 121,237 | 60.18 ms | 0.869 ms |
| Fast 1 (`-1`) | 95,094 | 57.32 ms | 0.938 ms |
| Level 1 | 63,237 | 56.91 ms | 1.034 ms |
| Level 2 | 64,887 | 56.72 ms | 1.081 ms |
| Level 3 | 63,957 | 55.85 ms | 1.484 ms |
| Level 4 | 63,948 | 55.67 ms | 1.651 ms |
| Level 5 | 58,926 | 58.29 ms | 4.591 ms |
| Default | 63,957 | 57.22 ms | 1.475 ms |

`Default` uses libzstd input `0`, which selects its default level `3`.

For this workload, level `1` is the observed Pareto knee. Levels `2` through
`4` used more origin CPU without reducing the payload, while level `5` saved
only another 4,311 bytes at an additional 3.557 ms of compression time.
End-to-end medians include network variation, so the chart uses origin
compression time and deterministic wire ratio to identify the trade-off.

Streaming has a different tradeoff. With 100 records per application chunk,
Fast 5 preserved a much lower TTFB than levels `1` and `3`, while still
reducing the 1.55 MB response to about 194 KB. If one setting must cover both
buffered and streamed responses, Fast 1 is a reasonable latency-first
compromise. Re-test with production payloads and chunk sizes before choosing a
default.

## Important costs and cleanup

The stack creates an EC2 instance, ALB, CloudFront distribution, ECR assets,
and CloudWatch logs. It deliberately uses public subnets and no NAT gateway to
keep the demo smaller. Destroy it when finished:

```bash
npm run destroy
```
