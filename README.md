# FastAPI zstd compression behind CloudFront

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
  -c zstdLevel=3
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
  --runs 10

npm run benchmark -- \
  'https://DISTRIBUTION' \
  --path '/streamed?records=10000&text_size=512&chunk_records=100' \
  --runs 10
```

Run the same commands against the ALB output to separate CloudFront latency
from application compression cost. For one-core compression throughput, use
the `throughput_mib_s` value in the ECS application logs; the client-side
number also includes JSON generation, network, ALB, and CloudFront.

## Important costs and cleanup

The stack creates an EC2 instance, ALB, CloudFront distribution, ECR assets,
and CloudWatch logs. It deliberately uses public subnets and no NAT gateway to
keep the demo smaller. Destroy it when finished:

```bash
npm run destroy
```
