import { Template } from 'aws-cdk-lib/assertions';
import { Port, SecurityGroup, Vpc } from 'aws-cdk-lib/aws-ec2';
import {
  DatabaseInstance,
  DatabaseInstanceEngine,
  PostgresEngineVersion,
} from 'aws-cdk-lib/aws-rds';
import { App, Stack } from 'aws-cdk-lib/core';
import { SharedDatabaseDatabase } from './cdk-shared-database';

describe('cdkSharedDatabase', () => {
  it('should work with a created db instance', () => {
    const app = new App();

    const stack = new Stack(app, 'TestStack');

    const sharedDatabase = new DatabaseInstance(stack, 'SharedDb', {
      engine: DatabaseInstanceEngine.postgres({
        version: PostgresEngineVersion.VER_14_2,
      }),
      vpc: new Vpc(stack, 'Vpc'),
    });

    new SharedDatabaseDatabase(stack, 'InstanceDb', {
      sharedDatabase,
      databaseInstanceName: 'instancedb',
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SecretsManager::Secret', 2);
    template.resourceCountIs('AWS::RDS::DBInstance', 1);
    template.resourceCountIs('Custom::SharedDatabaseDatabase', 1);
  });

  it('should work with a referenced db instance', () => {
    const app = new App();

    const stack = new Stack(app, 'TestStack');

    new SharedDatabaseDatabase(stack, 'InstanceDb', {
      databaseInstanceName: 'instancedb',
      sharedDatabase: {
        instanceIdentifier: 'abc-123',
        defaultPort: Port.tcp(5432),
        secret: 'shareddb/secret-123',
        securityGroups: ['sg-123'],
        vpc: Vpc.fromVpcAttributes(stack, 'Vpc', {
          availabilityZones: ['us-abc-123'],
          publicSubnetIds: ['subnet-123'],
          privateSubnetIds: ['subnet-234'],
          vpcId: 'vpc-123',
        }),
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs('AWS::SecretsManager::Secret', 1);
    template.resourceCountIs('AWS::RDS::DBInstance', 0);
    template.resourceCountIs('Custom::SharedDatabaseDatabase', 1);
  });

  describe('when the stack is destroyed', () => {
    // CloudFormation deletes a resource before the ones it depends on
    const expectDbToGoBeforeItsIngressRule = (stack: Stack) => {
      // also throws if the template has a dependency cycle
      const template = Template.fromStack(stack);
      const [db] = Object.values(
        template.findResources('Custom::SharedDatabaseDatabase')
      );
      const rules = Object.entries(
        template.findResources('AWS::EC2::SecurityGroupIngress')
      )
        .filter(([, rule]) =>
          JSON.stringify(rule.Properties.SourceSecurityGroupId).includes(
            'OnEventVpc'
          )
        )
        .map(([id]) => id);
      expect(rules).toHaveLength(1);
      expect(db.DependsOn).toEqual(expect.arrayContaining(rules));
    };

    it.each([
      ['by ID', () => 'sg-123'],
      [
        'as a construct',
        (stack: Stack) =>
          SecurityGroup.fromSecurityGroupId(stack, 'Group', 'sg-123'),
      ],
    ])(
      'should delete the db while the security group given %s still lets it in',
      (_, securityGroup) => {
        const stack = new Stack(new App(), 'TestStack');

        new SharedDatabaseDatabase(stack, 'InstanceDb', {
          databaseInstanceName: 'instancedb',
          sharedDatabase: {
            instanceIdentifier: 'abc-123',
            defaultPort: Port.tcp(5432),
            secret: 'shareddb/secret-123',
            securityGroups: [securityGroup(stack)],
            vpc: new Vpc(stack, 'Vpc'),
          },
        });

        expectDbToGoBeforeItsIngressRule(stack);
      }
    );

    it('should do so for a server in the same stack, also if an app waits for the db', () => {
      const stack = new Stack(new App(), 'TestStack');
      const vpc = new Vpc(stack, 'Vpc');

      const db = new SharedDatabaseDatabase(stack, 'InstanceDb', {
        sharedDatabase: new DatabaseInstance(stack, 'SharedDb', {
          engine: DatabaseInstanceEngine.postgres({
            version: PostgresEngineVersion.VER_14_2,
          }),
          vpc,
        }),
        databaseInstanceName: 'instancedb',
      });
      const app = new SecurityGroup(stack, 'App', { vpc });
      app.node.addDependency(db);
      db.connections.allowDefaultPortFrom(app);

      expectDbToGoBeforeItsIngressRule(stack);
    });
  });
});
