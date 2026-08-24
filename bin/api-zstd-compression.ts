#!/usr/bin/env node
import 'source-map-support/register.js';
import * as cdk from 'aws-cdk-lib';
import { ApiZstdCompressionStack } from '../lib/api-zstd-compression-stack.js';

const app = new cdk.App();

new ApiZstdCompressionStack(app, 'ApiZstdCompressionStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
  description:
    'CloudFront, ALB, and ECS-on-c7 demo for transparent FastAPI zstd compression',
});

