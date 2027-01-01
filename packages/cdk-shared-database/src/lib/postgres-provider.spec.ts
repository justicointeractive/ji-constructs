import { execFileSync } from 'child_process';
import { Client } from 'pg';
import { createDatabase, deleteDatabase } from './postgres-provider';
import { Credentials } from './types';

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8' }).trim();

describe.each([14, 15, 16])('pg provider on PostgreSQL %i', (version) => {
  // as on RDS, the shared user isn't a superuser
  const superuser: Credentials = { username: 'rdsadmin', password: 'password' };
  const shared: Credentials = { username: 'postgres', password: 'password' };

  let container: string;
  let server: { host: string; port: number };
  let client: Client;

  async function query(login: Credentials, database: string, text: string) {
    const connection = new Client({
      ...server,
      user: login.username,
      password: login.password,
      database,
    });
    await connection.connect();
    try {
      return (await connection.query(text)).rows;
    } finally {
      await connection.end();
    }
  }

  const asOwner = (login: Credentials, text: string) =>
    query(login, login.username as string, text);

  const create = (
    instanceConnectionOptions: Credentials,
    templateDatabaseInstanceName?: string
  ) =>
    createDatabase(client, {
      sharedConnectionOptions: { ...server, ...shared },
      instanceConnectionOptions,
      templateDatabaseInstanceName,
    });

  const drop = (instanceConnectionOptions: Credentials) =>
    deleteDatabase(client, {
      sharedConnectionOptions: shared,
      instanceConnectionOptions,
    });

  beforeAll(async () => {
    container = docker(
      'run',
      '--detach',
      '--rm',
      '--publish=127.0.0.1::5432',
      `--env=POSTGRES_USER=${superuser.username}`,
      `--env=POSTGRES_PASSWORD=${superuser.password}`,
      `postgres:${version}-alpine`
    );
    const [host, port] = docker('port', container, '5432/tcp').split(':');
    server = { host, port: Number(port) };

    for (let tries = 0; ; tries += 1) {
      try {
        await query(
          superuser,
          'postgres',
          `CREATE ROLE postgres LOGIN CREATEDB CREATEROLE PASSWORD '${shared.password}';
           GRANT pg_signal_backend TO postgres;`
        );
        break;
      } catch (error) {
        if (tries > 60) throw error;
        await new Promise((done) => setTimeout(done, 500));
      }
    }

    client = new Client({
      ...server,
      user: shared.username,
      password: shared.password,
      database: 'postgres',
    });
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (container) docker('rm', '--force', container);
  });

  it('should create and drop a db in which its login can create tables', async () => {
    const login: Credentials = { username: 'single-db', password: 'password1' };
    await create(login);
    await asOwner(login, `CREATE TABLE test (id int)`);
    await drop(login);
  });

  it('should create new, then from template and then drop both dbs', async () => {
    const login1: Credentials = { username: 'db-1', password: 'password1' };
    const login2: Credentials = { username: 'db-2', password: 'password2' };
    await create(login1);
    await asOwner(
      login1,
      `CREATE TABLE test (id int); INSERT INTO test VALUES (1);`
    );

    await create(login2, login1.username);
    expect(await asOwner(login1, `SELECT * FROM test`)).toEqual([{ id: 1 }]);

    // nothing in the copy still belongs to the template's login
    await drop(login1);
    await asOwner(login2, `ALTER TABLE test ADD COLUMN name text`);
    await asOwner(login2, `CREATE TABLE another (id int)`);
    expect(await asOwner(login2, `SELECT id FROM test`)).toEqual([{ id: 1 }]);
    await drop(login2);
  });

  it('should keep the ADMIN option on a login it did not create', async () => {
    const old: Credentials = { username: 'old-db', password: 'password1' };
    const copy: Credentials = { username: 'old-copy', password: 'password2' };
    await query(
      superuser,
      'postgres',
      `CREATE USER "old-db" PASSWORD '${old.password}';
       GRANT "old-db" TO postgres WITH ADMIN OPTION;`
    );
    await client.query(`CREATE DATABASE "old-db"`);

    await create(copy, old.username);
    const { rows } = await client.query(
      `SELECT pg_has_role('old-db', 'USAGE WITH ADMIN OPTION') AS admin`
    );
    expect(rows).toEqual([{ admin: true }]);

    await drop(copy);
    await drop(old);
  });
});
