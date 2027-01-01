import { createServer, Server } from 'http';
import { AddressInfo } from 'net';

jest.mock('./getSecrets', () => ({
  getSecrets: async () => ({
    instanceConnectionOptions: { username: 'instancedb' },
  }),
}));

describe('OnEvent', () => {
  let server: Server;
  let calls: number;
  let answers: { status: number; error?: string }[];

  const invoke = async () => {
    const { handler } = await import('./cdk-shared-database.OnEvent');
    return handler(
      {
        RequestType: 'Delete',
        ResourceProperties: {
          databaseInstanceName: 'instancedb',
          VPC_LAMBDA_ARN: 'vpc-function',
        },
      } as never,
      {} as never,
      () => undefined
    );
  };

  beforeEach(async () => {
    calls = 0;
    server = createServer((_, response) => {
      const { status, error } = answers[Math.min(calls, answers.length - 1)];
      calls += 1;
      response.writeHead(status, error ? { 'x-amzn-errortype': error } : {});
      response.end(JSON.stringify(error ? { Message: error } : { ok: true }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

    // the handler keeps its client, so every test needs a new one
    jest.resetModules();
    const { config } = await import('aws-sdk');
    config.update({
      region: 'us-east-1',
      accessKeyId: 'id',
      secretAccessKey: 'key',
    });
    config.lambda = {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    };

    // don't really wait between two tries
    const { setTimeout } = global;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation(((run: () => void, ms = 0) =>
        setTimeout(run, ms > 1000 ? 0 : ms)) as never);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise((done) => server.close(done));
  });

  it('should wait for a function that AWS put to sleep', async () => {
    const asleep = { status: 502, error: 'ResourceNotReadyException' };
    answers = [...Array(10).fill(asleep), { status: 200 }];
    await expect(invoke()).resolves.toEqual({ ok: true });
    expect(calls).toBe(11);
  });

  it('should not call again when the function may already be running', async () => {
    answers = [{ status: 500, error: 'ServiceException' }];
    await expect(invoke()).rejects.toThrow('ServiceException');
    expect(calls).toBe(1);
  });
});
