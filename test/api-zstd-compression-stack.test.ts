import { strict as assert } from 'node:assert';
import test from 'node:test';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { ApiZstdCompressionStack } from '../lib/api-zstd-compression-stack.js';

function synthesizeTemplate(): Template {
  const app = new cdk.App({
    context: {
      instanceType: 'c7i.large',
      cpuArchitecture: 'x86_64',
      desiredCount: 1,
      zstdLevel: 3,
    },
  });
  const stack = new ApiZstdCompressionStack(app, 'TestStack', {
    env: { account: '111111111111', region: 'eu-west-1' },
  });
  return Template.fromStack(stack);
}

test('creates the CloudFront, ALB, and ECS path', () => {
  const template = synthesizeTemplate();

  template.resourceCountIs('AWS::CloudFront::Distribution', 1);
  template.resourceCountIs('AWS::ElasticLoadBalancingV2::LoadBalancer', 1);
  template.resourceCountIs('AWS::ECS::Service', 1);
  template.resourceCountIs('AWS::ECS::TaskDefinition', 1);
  template.resourceCountIs('AWS::AutoScaling::AutoScalingGroup', 1);

  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    NetworkMode: 'awsvpc',
    ContainerDefinitions: Match.arrayWith([
      Match.objectLike({
        Cpu: 1024,
        PortMappings: Match.arrayWith([
          Match.objectLike({ ContainerPort: 8000 }),
        ]),
      }),
    ]),
  });
});

test('disables CloudFront caching and automatic compression', () => {
  const template = synthesizeTemplate();
  const distributions = template.findResources(
    'AWS::CloudFront::Distribution',
  );
  const configurations = Object.values(distributions).map(
    (resource) => resource.Properties.DistributionConfig,
  );

  assert.equal(configurations.length, 1);
  assert.equal(configurations[0].DefaultCacheBehavior.Compress, false);
  assert.ok(configurations[0].DefaultCacheBehavior.CachePolicyId);
  assert.ok(configurations[0].DefaultCacheBehavior.OriginRequestPolicyId);
});

test('rejects an architecture and instance-family mismatch', () => {
  const app = new cdk.App({
    context: {
      instanceType: 'c7g.large',
      cpuArchitecture: 'x86_64',
    },
  });

  assert.throws(
    () =>
      new ApiZstdCompressionStack(app, 'InvalidStack', {
        env: { account: '111111111111', region: 'eu-west-1' },
      }),
    /does not match cpuArchitecture/,
  );
});

test('allows libzstd fast-mode settings below negative seven', () => {
  const app = new cdk.App({
    context: {
      instanceType: 'c7i.large',
      cpuArchitecture: 'x86_64',
      zstdLevel: -100,
    },
  });
  const stack = new ApiZstdCompressionStack(app, 'FastModeStack', {
    env: { account: '111111111111', region: 'eu-west-1' },
  });
  const template = Template.fromStack(stack);

  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    ContainerDefinitions: Match.arrayWith([
      Match.objectLike({
        Environment: Match.arrayWith([
          Match.objectLike({ Name: 'ZSTD_LEVEL', Value: '-100' }),
        ]),
      }),
    ]),
  });
});

test('exposes the dense benchmark level allow-list', () => {
  const template = synthesizeTemplate();

  template.hasResourceProperties('AWS::ECS::TaskDefinition', {
    ContainerDefinitions: Match.arrayWith([
      Match.objectLike({
        Environment: Match.arrayWith([
          Match.objectLike({
            Name: 'ZSTD_ALLOWED_LEVEL_OVERRIDES',
            Value: '-100,-50,-20,-10,-7,-5,-3,-2,-1,0,1,2,3,4,5',
          }),
        ]),
      }),
    ]),
  });
});
