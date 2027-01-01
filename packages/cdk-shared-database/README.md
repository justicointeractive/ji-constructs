# cdk-shared-database

## Example

```typescript
import { SharedDatabaseDatabase } from 'cdk-shared-database';
// ...
const db = new SharedDatabaseDatabase(this, 'Db', {
  databaseInstanceName: `${appName}-${stageName}`,
  sharedDatabase: {
    defaultPort: Port.tcp(5432),
    instanceIdentifier: 'shareddb-1',
    secret: 'shared/shareddb-1',
    vpc,
    securityGroups: ['sg-abc123'],
  },
  removalPolicy: RemovalPolicy.RETAIN,
});
```

## PostgreSQL versions

Tested with PostgreSQL 14, 15 and 16, with a shared user that isn't a superuser, as on RDS.

- **Connections without TLS:** the construct connects without TLS. From version 15, RDS refuses that by default, so the server needs a parameter group with `rds.force_ssl` set to `0`.
- **Logins from before an upgrade to 16:** since PostgreSQL 16, a user with `CREATEROLE` can only grant and drop logins on which it has the `ADMIN` option. It gets that option on logins it creates on 16, but not on older ones. Without it, copying such a database as a template is refused, and deleting it leaves the login behind. To prevent both, run this as the shared user **before** the upgrade, once for every login:

  ```sql
  GRANT "the-login" TO CURRENT_USER WITH ADMIN OPTION;
  ```

## Running unit tests

Run `nx test cdk-shared-database` to execute the unit tests via [Jest](https://jestjs.io). They start PostgreSQL 14, 15 and 16 in Docker.

## Running lint

Run `nx lint cdk-shared-database` to execute the lint via [ESLint](https://eslint.org/).
