import { execFileSync } from 'child_process';
import { Client } from 'pg';
import { createDatabase, deleteDatabase } from './postgres-provider';
import { Credentials } from './types';

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8' }).trim();

// As on RDS: 'rdsadmin' is the superuser, which only AWS can use, and 'postgres' is the shared user.
const PASSWORD = 'password';
const shared: Credentials = { username: 'postgres', password: PASSWORD };

describe.each([14, 15, 16])('pg provider on PostgreSQL %i', (version) => {
  let container: string;
  let server: { host: string; port: number };
  let client: Client;
  let names = 0;

  const newCredentials = (): Credentials => ({
    username: `test-login-${(names += 1)}`,
    password: `password${names}`,
  });

  async function as<T>(
    { username, password }: Credentials,
    database: string | undefined,
    run: (client: Client) => Promise<T>
  ): Promise<T> {
    const connection = new Client({
      ...server,
      user: username,
      password,
      database,
    });
    await connection.connect();
    try {
      return await run(connection);
    } finally {
      await connection.end();
    }
  }

  const admin = <T>(database: string, run: (client: Client) => Promise<T>) =>
    as({ username: 'rdsadmin', password: PASSWORD }, database, run);

  const create = (login: Credentials, templateDatabaseInstanceName?: string) =>
    createDatabase(client, {
      sharedConnectionOptions: { ...shared, ...server },
      instanceConnectionOptions: login,
      templateDatabaseInstanceName,
    });

  const drop = (login: Credentials) =>
    deleteDatabase(client, {
      sharedConnectionOptions: { ...shared, ...server },
      instanceConnectionOptions: login,
    });

  /** A login and its database from before an upgrade, when 'public' was open to everybody. */
  async function createWithoutSharedUser(): Promise<Credentials> {
    const login = newCredentials();
    await admin('postgres', async (connection) => {
      await connection.query(
        `CREATE USER "${login.username}" PASSWORD '${login.password}'`
      );
      await connection.query(
        `CREATE DATABASE "${login.username}" OWNER postgres`
      );
    });
    await admin(login.username as string, async (connection) => {
      await connection.query(`ALTER SCHEMA public OWNER TO rdsadmin`);
      await connection.query(`GRANT CREATE ON SCHEMA public TO PUBLIC`);
    });
    await writeTestTable(login);
    return login;
  }

  const writeTestTable = (login: Credentials) =>
    as(login, login.username, async (connection) => {
      await connection.query(`CREATE TABLE test (id int)`);
      await connection.query(`INSERT INTO test VALUES (1)`);
    });

  const readTestTable = (login: Credentials) =>
    as(login, login.username, async (connection) => {
      return (await connection.query(`SELECT * FROM test`)).rows;
    });

  const exists = async (login: Credentials) => {
    const { rows } = await client.query(
      `SELECT EXISTS (SELECT FROM pg_database WHERE datname = $1) AS database,
              EXISTS (SELECT FROM pg_roles WHERE rolname = $1) AS login`,
      [login.username]
    );
    return rows[0];
  };

  const memberships = async () =>
    (
      await client.query(
        `SELECT roleid::regrole::text AS role, admin_option FROM pg_auth_members
         WHERE member = 'postgres'::regrole ORDER BY 1, 2`
      )
    ).rows;

  beforeAll(async () => {
    container = docker(
      'run',
      '--detach',
      '--rm',
      '--publish=127.0.0.1::5432',
      '--env=POSTGRES_USER=rdsadmin',
      `--env=POSTGRES_PASSWORD=${PASSWORD}`,
      `postgres:${version}-alpine`
    );
    const [host, port] = docker('port', container, '5432/tcp').split(':');
    server = { host, port: Number(port) };

    for (let tries = 0; ; tries += 1) {
      try {
        await admin('postgres', async (connection) => {
          await connection.query(`CREATE ROLE rds_superuser`);
          await connection.query(
            `GRANT pg_signal_backend TO rds_superuser WITH ADMIN OPTION`
          );
          await connection.query(
            `CREATE ROLE postgres LOGIN CREATEDB CREATEROLE PASSWORD '${PASSWORD}'`
          );
          await connection.query(`GRANT rds_superuser TO postgres`);
        });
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

  it('should run as a user that is not a superuser', async () => {
    const { rows } = await client.query(
      `SELECT rolsuper, current_setting('server_version_num')::int / 10000 AS version
       FROM pg_roles WHERE rolname = current_user`
    );
    expect(rows).toEqual([{ rolsuper: false, version }]);
  });

  it('should create a db in which its login can create tables, and drop both', async () => {
    const login = newCredentials();
    await create(login);
    await writeTestTable(login);
    expect(await readTestTable(login)).toEqual([{ id: 1 }]);

    await drop(login);
    expect(await exists(login)).toEqual({ database: false, login: false });
  });

  it('should create new, then from template and then drop both dbs', async () => {
    const before = await memberships();
    const login1 = newCredentials();
    const login2 = newCredentials();
    await create(login1);
    await writeTestTable(login1);

    // a connection of the template's login must not stand in the way
    const open = new Client({
      ...server,
      user: login1.username,
      password: login1.password,
      database: login1.username,
    });
    open.on('error', () => undefined);
    await open.connect();

    await create(login2, login1.username);

    // the new login owns the copy: it reads, changes and adds tables
    expect(await readTestTable(login2)).toEqual([{ id: 1 }]);
    await as(login2, login2.username, async (connection) => {
      await connection.query(`ALTER TABLE test ADD COLUMN name text`);
      await connection.query(`CREATE TABLE another (id int)`);
    });
    // the template still works and didn't change
    expect(await readTestTable(login1)).toEqual([{ id: 1 }]);

    // nothing in the copy refers to the template's login
    await drop(login1);
    expect(await exists(login1)).toEqual({ database: false, login: false });
    expect(await readTestTable(login2)).toEqual([{ id: 1, name: null }]);

    await drop(login2);
    expect(await exists(login2)).toEqual({ database: false, login: false });
    expect(await memberships()).toEqual(before);
  });

  describe('with a login that the shared user did not create', () => {
    it('should copy and drop it when the shared user has the ADMIN option on it', async () => {
      const old = await createWithoutSharedUser();
      await admin('postgres', (connection) =>
        connection.query(
          `GRANT "${old.username}" TO postgres WITH ADMIN OPTION`
        )
      );
      const before = await memberships();
      const copy = newCredentials();
      await create(copy, old.username);
      expect(await readTestTable(copy)).toEqual([{ id: 1 }]);
      await as(copy, copy.username, (connection) =>
        connection.query(`CREATE TABLE another (id int)`)
      );
      expect(await readTestTable(old)).toEqual([{ id: 1 }]);

      await drop(copy);
      expect(await memberships()).toEqual(before);
      await drop(old);
      expect(await exists(old)).toEqual({ database: false, login: false });
    });

    if (version < 16) {
      it('should copy and drop it without the ADMIN option', async () => {
        const old = await createWithoutSharedUser();
        const copy = newCredentials();
        await create(copy, old.username);
        expect(await readTestTable(copy)).toEqual([{ id: 1 }]);
        await drop(copy);
        await drop(old);
        expect(await exists(old)).toEqual({ database: false, login: false });
      });
    } else {
      it('should refuse to copy it without the ADMIN option, before changing anything', async () => {
        const old = await createWithoutSharedUser();
        const copy = newCredentials();
        await expect(create(copy, old.username)).rejects.toThrow(
          `GRANT "${old.username}" TO <the shared user> WITH ADMIN OPTION`
        );
        expect(await exists(copy)).toEqual({ database: false, login: false });
        expect(await readTestTable(old)).toEqual([{ id: 1 }]);
      });

      it('should drop its db and leave the login without the ADMIN option', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation();
        const old = await createWithoutSharedUser();
        await drop(old);
        expect(await exists(old)).toEqual({ database: false, login: true });
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`login '${old.username}' was left behind`)
        );
        warn.mockRestore();
      });
    }
  });

  it('should say so when the template does not exist', async () => {
    const login = newCredentials();
    await expect(create(login, 'nothing')).rejects.toThrow(
      `login 'nothing' of the template database doesn't exist`
    );
    expect(await exists(login)).toEqual({ database: false, login: false });
  });
});
