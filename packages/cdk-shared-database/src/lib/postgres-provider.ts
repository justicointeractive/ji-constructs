import { Client } from 'pg';
import { DbEventProps, EventProps } from './types';

const sql = String.raw;

export const postgresProvider = {
  async connect(props: EventProps) {
    const { sharedConnectionOptions } = props;
    const pg = await import('pg');
    const client = new pg.Client({
      ...sharedConnectionOptions,
      user: sharedConnectionOptions.username,
    });
    console.log(
      `connecting to pg '${sharedConnectionOptions.host}:${sharedConnectionOptions.port}`
    );
    await client.connect();
    console.log(
      `connected to pg '${sharedConnectionOptions.host}:${sharedConnectionOptions.port}`
    );
    return client;
  },
  async create(props: EventProps) {
    const client = await this.connect(props);
    await createDatabase(client, props);
  },
  async delete(props: EventProps) {
    const client = await this.connect(props);
    await deleteDatabase(client, props);
  },
};

export async function createDatabase(client: Client, props: DbEventProps) {
  const {
    sharedConnectionOptions: sharedCredentials,
    instanceConnectionOptions: credentials,
    templateDatabaseInstanceName,
  } = props;

  const statements: string[] = [];
  const finallyStatements: string[] = [];

  if (templateDatabaseInstanceName) {
    // find out before anything is changed
    await assertCanActAs(client, templateDatabaseInstanceName);

    // in order to use template database, we need to disconnect all users
    statements.push(
      sql`ALTER DATABASE "${templateDatabaseInstanceName}" allow_connections false;`,
      sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${templateDatabaseInstanceName}' AND pid <> pg_backend_pid();`,
      sql`CREATE DATABASE "${credentials.username}" WITH TEMPLATE "${templateDatabaseInstanceName}";`
    );
    finallyStatements.push(
      sql`ALTER DATABASE "${templateDatabaseInstanceName}" allow_connections true;`
    );
  } else {
    statements.push(sql`CREATE DATABASE "${credentials.username}";`);
  }

  statements.push(
    sql`CREATE USER "${credentials.username}" WITH ENCRYPTED PASSWORD '${credentials.password}';`,
    sql`GRANT ALL PRIVILEGES ON DATABASE "${credentials.username}" TO "${credentials.username}";`
  );

  try {
    await executeStatements(client, statements);
  } finally {
    await executeStatements(client, finallyStatements);
  }

  const pg = await import('pg');

  const newDatabaseClient = new pg.Client({
    ...sharedCredentials,
    user: sharedCredentials?.username,
    database: credentials.username,
  });

  await newDatabaseClient.connect();

  try {
    if (templateDatabaseInstanceName) {
      await reassignOwned(
        newDatabaseClient,
        templateDatabaseInstanceName,
        credentials.username as string
      );
    }
    await allowCreateInPublic(
      newDatabaseClient,
      credentials.username as string
    );
  } finally {
    await newDatabaseClient.end();
  }
}

export async function deleteDatabase(client: Client, props: DbEventProps) {
  const { instanceConnectionOptions: credentials } = props;
  await executeStatements(client, [
    sql`DROP DATABASE IF EXISTS "${credentials.username}";`,
  ]);

  const rights = await rightsOver(client, credentials.username as string);
  if (rights && !rights.canGrant) {
    // failing here would keep the whole stack from being deleted
    console.warn(
      `login '${credentials.username}' was left behind without a database: ${ADMIN_OPTION_NEEDED}`
    );
    return;
  }

  await executeStatements(client, [
    sql`DROP USER IF EXISTS "${credentials.username}";`,
  ]);
}

const ADMIN_OPTION_NEEDED =
  'since PostgreSQL 16, a login can only be granted or dropped by a role that has the ADMIN option on it, not by every role with CREATEROLE';

/**
 * What the connected user, who isn't a superuser on RDS, may do with another login. Undefined if
 * that login doesn't exist.
 *
 * Since PostgreSQL 16 a user has the ADMIN option on the logins it creates itself, but not on logins
 * that were there before, for example before an upgrade from an earlier version.
 */
async function rightsOver(
  client: Client,
  role: string
): Promise<{ isMember: boolean; canGrant: boolean } | undefined> {
  const { rows } = await client.query(
    sql`
      SELECT
        pg_has_role(current_user, oid, 'USAGE') AS "isMember",
        current_setting('server_version_num')::int < 160000
          OR pg_has_role(current_user, oid, 'MEMBER WITH ADMIN OPTION') AS "canGrant"
      FROM pg_roles WHERE rolname = $1`,
    [role]
  );
  return rows[0];
}

async function assertCanActAs(client: Client, role: string) {
  const rights = await rightsOver(client, role);
  if (!rights) {
    throw new Error(`login '${role}' of the template database doesn't exist`);
  }
  if (!rights.isMember && !rights.canGrant) {
    throw new Error(
      `can't copy database '${role}', because its tables can't be handed to the new login: ${ADMIN_OPTION_NEEDED}. ` +
        `Such a role, or an earlier version of PostgreSQL, has to run: GRANT "${role}" TO <the shared user> WITH ADMIN OPTION;`
    );
  }
}

/** Hands everything in the connected database from one login to another. */
async function reassignOwned(client: Client, from: string, to: string) {
  // only take back what was granted here: an ADMIN option that was there before is needed again
  const borrowed: string[] = [];
  try {
    for (const role of [from, to]) {
      if (!(await rightsOver(client, role))?.isMember) {
        await client.query(sql`GRANT "${role}" TO CURRENT_USER;`);
        borrowed.push(role);
      }
    }
    await client.query(sql`REASSIGN OWNED BY "${from}" TO "${to}";`);
  } finally {
    for (const role of borrowed) {
      await client.query(sql`REVOKE "${role}" FROM CURRENT_USER;`);
    }
  }

  // the copy has the template's grants too, and they would keep the template's login from being dropped
  const { rows } = await client.query(
    sql`
      SELECT 1 FROM pg_namespace, aclexplode(nspacl) AS acl
      WHERE nspname = 'public' AND acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)`,
    [from]
  );
  if (rows.length > 0) {
    await client.query(sql`REVOKE ALL ON SCHEMA public FROM "${from}";`);
  }
}

/**
 * Since PostgreSQL 15 only the owner of a database may create tables in its schema 'public'. The
 * shared user owns the database, so the new login needs a grant.
 */
async function allowCreateInPublic(client: Client, role: string) {
  const { rows } = await client.query(
    sql`
      SELECT has_schema_privilege($1, oid, 'CREATE') AS "canCreate"
      FROM pg_namespace WHERE nspname = 'public'`,
    [role]
  );
  if (rows[0]?.canCreate === false) {
    await client.query(sql`GRANT ALL ON SCHEMA public TO "${role}";`);
  }
}

async function executeStatements(client: Client, statements: string[]) {
  for (const statement of statements) {
    await client.query(statement);
  }
}
