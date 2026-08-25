import * as path from 'node:path';
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
} from 'aws-cdk-lib';
import * as autoscaling from 'aws-cdk-lib/aws-autoscaling';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

type CpuArchitectureName = 'x86_64' | 'arm64';
const LIBZSTD_MIN_COMPRESSION_LEVEL = -131_072;

export class ApiZstdCompressionStack extends Stack {
  public constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const instanceTypeName = this.node.tryGetContext('instanceType') as
      | string
      | undefined;
    const architectureName = this.node.tryGetContext('cpuArchitecture') as
      | CpuArchitectureName
      | undefined;
    const desiredCountContext = this.node.tryGetContext('desiredCount') as
      | number
      | string
      | undefined;
    const zstdLevelContext = this.node.tryGetContext('zstdLevel') as
      | number
      | string
      | undefined;

    const instanceType = instanceTypeName ?? 'c7i.large';
    const architecture = architectureName ?? 'x86_64';
    const desiredCount = Number(desiredCountContext ?? 1);
    const zstdLevel = Number(zstdLevelContext ?? 1);

    if (!['x86_64', 'arm64'].includes(architecture)) {
      throw new Error(
        `cpuArchitecture must be x86_64 or arm64; received ${architecture}`,
      );
    }
    if (!Number.isInteger(desiredCount) || desiredCount < 1) {
      throw new Error('desiredCount must be a positive integer');
    }
    if (
      !Number.isInteger(zstdLevel) ||
      zstdLevel < LIBZSTD_MIN_COMPRESSION_LEVEL ||
      zstdLevel > 22
    ) {
      throw new Error(
        `zstdLevel must be an integer between ${LIBZSTD_MIN_COMPRESSION_LEVEL} and 22`,
      );
    }

    const isArm = architecture === 'arm64';
    if (instanceType.startsWith('c7g') !== isArm) {
      throw new Error(
        `instanceType ${instanceType} does not match cpuArchitecture ${architecture}. ` +
          'Use c7g with arm64, or c7i/c7a with x86_64.',
      );
    }

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        {
          name: 'public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
      ],
    });

    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      containerInsightsV2: ecs.ContainerInsights.ENABLED,
      enableFargateCapacityProviders: false,
    });

    const machineImage = ecs.EcsOptimizedImage.amazonLinux2023(
      isArm ? ecs.AmiHardwareType.ARM : ecs.AmiHardwareType.STANDARD,
    );

    const autoScalingGroup = new autoscaling.AutoScalingGroup(
      this,
      'Capacity',
      {
        vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        instanceType: new ec2.InstanceType(instanceType),
        machineImage,
        minCapacity: 1,
        maxCapacity: Math.max(1, desiredCount),
        associatePublicIpAddress: true,
        requireImdsv2: true,
        healthChecks: autoscaling.HealthChecks.ec2({
          gracePeriod: Duration.minutes(5),
        }),
      },
    );

    const capacityProvider = new ecs.AsgCapacityProvider(
      this,
      'CapacityProvider',
      {
        autoScalingGroup,
        enableManagedScaling: true,
        enableManagedTerminationProtection: false,
        targetCapacityPercent: 100,
      },
    );
    cluster.addAsgCapacityProvider(capacityProvider);

    const logGroup = new logs.LogGroup(this, 'ApplicationLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const taskDefinition = new ecs.Ec2TaskDefinition(this, 'TaskDefinition', {
      networkMode: ecs.NetworkMode.AWS_VPC,
    });

    const container = taskDefinition.addContainer('FastApi', {
      image: ecs.ContainerImage.fromAsset(path.join(__dirname, '..', 'app'), {
        platform: isArm
          ? ecrAssets.Platform.LINUX_ARM64
          : ecrAssets.Platform.LINUX_AMD64,
      }),
      cpu: 1024,
      memoryReservationMiB: 512,
      environment: {
        ZSTD_LEVEL: String(zstdLevel),
        ZSTD_MINIMUM_SIZE: '1024',
        ZSTD_STREAM_FLUSH_EACH_CHUNK: 'true',
        // Demo-only allow-list for comparing latency/ratio without redeploying.
        ZSTD_ALLOWED_LEVEL_OVERRIDES:
          '-100,-50,-20,-10,-7,-5,-3,-2,-1,0,1,2,3,4,5',
        ZSTD_ALLOW_QUERY_OVERRIDES: 'true',
        MAX_RESPONSE_BYTES: String(8 * 1024 * 1024),
        PUBLIC_WEB_ORIGINS:
          'https://piotrekwitkowski.github.io,http://localhost:5173',
      },
      logging: ecs.LogDrivers.awsLogs({
        logGroup,
        streamPrefix: 'fastapi',
      }),
      healthCheck: {
        command: [
          'CMD-SHELL',
          'python -c "import urllib.request; urllib.request.urlopen(\'http://127.0.0.1:8000/health\')"',
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(15),
      },
    });
    container.addPortMappings({
      containerPort: 8000,
      protocol: ecs.Protocol.TCP,
      name: 'http',
    });

    const applicationSecurityGroup = new ec2.SecurityGroup(
      this,
      'ApplicationSecurityGroup',
      {
        vpc,
        allowAllOutbound: true,
        description: 'FastAPI ECS task ingress from the ALB',
      },
    );

    const service = new ecs.Ec2Service(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount,
      capacityProviderStrategies: [
        {
          capacityProvider: capacityProvider.capacityProviderName,
          weight: 1,
        },
      ],
      securityGroups: [applicationSecurityGroup],
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { rollback: true },
      enableExecuteCommand: false,
    });

    const loadBalancerSecurityGroup = new ec2.SecurityGroup(
      this,
      'LoadBalancerSecurityGroup',
      {
        vpc,
        allowAllOutbound: true,
        description: 'Public HTTP ingress for the demo ALB',
      },
    );
    loadBalancerSecurityGroup.addIngressRule(
      ec2.Peer.anyIpv4(),
      ec2.Port.tcp(80),
      'Public demo HTTP endpoint',
    );
    applicationSecurityGroup.addIngressRule(
      loadBalancerSecurityGroup,
      ec2.Port.tcp(8000),
      'FastAPI traffic from ALB',
    );

    const loadBalancer = new elbv2.ApplicationLoadBalancer(
      this,
      'LoadBalancer',
      {
        vpc,
        internetFacing: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        securityGroup: loadBalancerSecurityGroup,
      },
    );
    loadBalancer.setAttribute(
      'routing.http.drop_invalid_header_fields.enabled',
      'true',
    );

    const listener = loadBalancer.addListener('HttpListener', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
    });

    listener.addTargets('FastApiTargets', {
      port: 8000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [
        service.loadBalancerTarget({
          containerName: 'FastApi',
          containerPort: 8000,
        }),
      ],
      deregistrationDelay: Duration.seconds(15),
      healthCheck: {
        path: '/health',
        healthyHttpCodes: '200',
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
      },
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Dynamic FastAPI zstd compression demo',
      defaultBehavior: {
        origin: new origins.LoadBalancerV2Origin(loadBalancer, {
          protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
          connectionAttempts: 3,
          connectionTimeout: Duration.seconds(10),
          readTimeout: Duration.seconds(60),
          keepaliveTimeout: Duration.seconds(60),
        }),
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        // Accept-Encoding cannot be placed in a CloudFront header allow-list.
        // With both compression flags disabled, this managed policy forwards
        // the viewer value unchanged along with the other viewer headers.
        originRequestPolicy:
          cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        compress: false,
        viewerProtocolPolicy:
          cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      },
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
    });

    new CfnOutput(this, 'DistributionUrl', {
      value: `https://${distribution.distributionDomainName}`,
    });
    new CfnOutput(this, 'LoadBalancerUrl', {
      value: `http://${loadBalancer.loadBalancerDnsName}`,
      description: 'Direct-origin URL, useful for comparing CloudFront overhead',
    });
    new CfnOutput(this, 'ClusterName', {
      value: cluster.clusterName,
    });
    new CfnOutput(this, 'ServiceName', {
      value: service.serviceName,
    });
    new CfnOutput(this, 'Configuration', {
      value: `${instanceType}/${architecture}, tasks=${desiredCount}, taskCpu=1024, zstdLevel=${zstdLevel}`,
    });
  }
}
