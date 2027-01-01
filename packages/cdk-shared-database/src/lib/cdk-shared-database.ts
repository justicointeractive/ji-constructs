import assert = require('assert');
import { CustomResource, Duration, RemovalPolicy } from 'aws-cdk-lib';
import {
  Connections,
  IConnectable,
  ISecurityGroup,
  IVpc,
  Port,
  SecurityGroup,
} from 'aws-cdk-lib/aws-ec2';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import {
  DatabaseCluster,
  DatabaseInstance,
  DatabaseSecret,
} from 'aws-cdk-lib/aws-rds';
import {
  AttachmentTargetType,
  ISecret,
  Secret,
  SecretAttachmentTargetProps,
} from 'aws-cdk-lib/aws-secretsmanager';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';

export type ExternalDatabase = (
  | { clusterIdentifier: string }
  | { instanceIdentifier: string }
) & {
  defaultPort: Port;
  securityGroups: (ISecurityGroup | string)[];
  secret: ISecret | string;
  vpc: IVpc;
};

export type SharedDatabaseDatabaseProps = {
  databaseInstanceName: string;

  removalPolicy?: RemovalPolicy.DESTROY | RemovalPolicy.RETAIN;

  sharedDatabase: DatabaseInstance | DatabaseCluster | ExternalDatabase;

  templateDatabaseInstanceName?: string;
};

export class SharedDatabaseDatabase extends Construct implements IConnectable {
  secret: DatabaseSecret;
  connections: Connections;

  constructor(
    scope: Construct,
    id: string,
    {
      databaseInstanceName,
      templateDatabaseInstanceName,
      ...props
    }: SharedDatabaseDatabaseProps
  ) {
    super(scope, id);

    const databaseInstanceSecret = (this.secret = new DatabaseSecret(
      this,
      'InstanceSecret',
      {
        username: databaseInstanceName,
      }
    ));

    const {
      sharedDatabase: { vpc, ...sharedDatabase },
    } = props;

    const secret =
      typeof sharedDatabase.secret === 'string'
        ? sharedDatabase.secret.startsWith('arn:')
          ? Secret.fromSecretCompleteArn(
              this,
              'SecretByName',
              sharedDatabase.secret
            )
          : Secret.fromSecretNameV2(this, 'SecretByName', sharedDatabase.secret)
        : sharedDatabase.secret;

    this.connections =
      'connections' in sharedDatabase
        ? sharedDatabase.connections
        : new Connections({
            defaultPort: sharedDatabase.defaultPort,
            securityGroups: sharedDatabase.securityGroups.map((sg, i) =>
              typeof sg === 'string'
                ? SecurityGroup.fromSecurityGroupId(
                    this,
                    `SecurityGroup${i}`,
                    sg
                  )
                : sg
            ),
          });

    assert(secret, 'secret must be attached to database instance');

    const secretTarget: SecretAttachmentTargetProps | null =
      'instanceIdentifier' in sharedDatabase
        ? {
            targetType: AttachmentTargetType.RDS_DB_INSTANCE,
            targetId: sharedDatabase.instanceIdentifier,
          }
        : 'clusterIdentifier' in sharedDatabase
        ? {
            targetType: AttachmentTargetType.RDS_DB_CLUSTER,
            targetId: sharedDatabase.clusterIdentifier,
          }
        : null;

    assert(secretTarget);

    databaseInstanceSecret.attach({
      asSecretAttachmentTarget: () => secretTarget,
    });

    const onEventHandlerVpc = new NodejsFunction(this, 'OnEventVpc', {
      timeout: Duration.minutes(1),
      vpc,
      bundling: {
        nodeModules: ['pg'],
      },
    });

    const securityGroupChildren = () =>
      this.connections.securityGroups.flatMap((sg) => sg.node.children);
    const childrenBefore = securityGroupChildren();
    this.connections.allowDefaultPortFrom(onEventHandlerVpc);
    // only this rule: depending on the whole security group could be a cycle with the rules of other resources
    const ingressRules = securityGroupChildren().filter(
      (child) => !childrenBefore.includes(child)
    );

    const onEventHandler = new NodejsFunction(this, 'OnEvent', {
      // longer than it waits for OnEventVpc, shorter than the 15 minutes the provider waits for it
      timeout: Duration.minutes(10),
      bundling: {
        nodeModules: ['pg'],
      },
    });

    secret.grantRead(onEventHandler);
    databaseInstanceSecret.grantRead(onEventHandler);
    onEventHandlerVpc.grantInvoke(onEventHandler);

    const dbProvider = new Provider(this, 'Provider', {
      onEventHandler,
    });

    const dbResource = new CustomResource(this, 'Db', {
      serviceToken: dbProvider.serviceToken,
      resourceType: 'Custom::SharedDatabaseDatabase',
      removalPolicy: props.removalPolicy,
      properties: {
        SHARED_CONNECTION_SECRET_ARN: secret.secretArn,
        INSTANCE_CONNECTION_SECRET_ARN: databaseInstanceSecret.secretArn,
        VPC_LAMBDA_ARN: onEventHandlerVpc.functionArn,
        databaseInstanceName,
        templateDatabaseInstanceName,
      },
    });

    dbResource.node.addDependency(
      secret,
      databaseInstanceSecret,
      onEventHandlerVpc,
      onEventHandler,
      dbProvider,
      // CloudFormation then drops the database before it closes the way to it
      ...ingressRules
    );
  }
}
