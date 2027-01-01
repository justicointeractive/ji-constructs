import type { CdkCustomResourceHandler } from 'aws-lambda';
import { AWSError, Lambda } from 'aws-sdk';
import { getSecrets } from './getSecrets';
import assert = require('assert');

// After weeks without a call AWS puts a function in a VPC to sleep. The next call only wakes it up and fails,
// and so does every call until it's awake, which can take minutes. Nothing else is tried again, because after
// another error the function may be running.
const lambda = new Lambda({
  maxRetries: 30,
  retryDelayOptions: {
    customBackoff: (_, error) =>
      (error as AWSError)?.code === 'ResourceNotReadyException' ? 10_000 : -1,
  },
});

// invoked outside of VPC which can access secrets manager but not the db cluster
export const handler: CdkCustomResourceHandler = async (event) => {
  const secrets = await getSecrets(event.ResourceProperties as any);

  assert(
    secrets.instanceConnectionOptions.username ===
      event.ResourceProperties.databaseInstanceName
  );

  // invoke this lambda within VPC which can communicate with db
  const result = await lambda
    .invoke({
      FunctionName: event.ResourceProperties.VPC_LAMBDA_ARN,
      Payload: JSON.stringify({
        ...event,
        ResourceProperties: {
          ...event.ResourceProperties,
          ...secrets,
        },
      }),
    })
    .promise();

  if (result.FunctionError) {
    throw new Error(result.FunctionError);
  }

  const resultJson = result.Payload?.toString();

  assert(resultJson);

  return JSON.parse(resultJson);
};
