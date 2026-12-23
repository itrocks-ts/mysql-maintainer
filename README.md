[![npm version](https://img.shields.io/npm/v/@itrocks/mysql-maintainer?logo=npm)](https://www.npmjs.org/package/@itrocks/mysql-maintainer)
[![npm downloads](https://img.shields.io/npm/dm/@itrocks/mysql-maintainer)](https://www.npmjs.org/package/@itrocks/mysql-maintainer)
[![GitHub](https://img.shields.io/github/last-commit/itrocks-ts/mysql-maintainer?color=2dba4e&label=commit&logo=github)](https://github.com/itrocks-ts/mysql-maintainer)
[![issues](https://img.shields.io/github/issues/itrocks-ts/mysql-maintainer)](https://github.com/itrocks-ts/mysql-maintainer/issues)
[![discord](https://img.shields.io/discord/1314141024020467782?color=7289da&label=discord&logo=discord&logoColor=white)](https://25.re/ditr)

# mysql-maintainer

Repairs schema errors and adds indexes for slow MySQL queries.

Connect this package to [`@itrocks/mysql`](https://github.com/itrocks-ts/mysql), then keep using your MySQL data
sources normally. Their database structure is maintained automatically, as operations need it, when persistent object
structures evolve. There are no migration files to write and no maintenance API to call.

## Use with the it.rocks framework

An application based on [`@itrocks/framework`](https://github.com/itrocks-ts/framework) needs the framework, the MySQL
data source, and this package:

```bash
npm i @itrocks/framework @itrocks/mysql @itrocks/mysql-maintainer
```

The package declares its composition automatically. Add the main MySQL data source to the project's `config.yaml`:

```yaml
dataSource:
  engine: '@itrocks/mysql'
  host: localhost
  user: application
  password: secret
  database: application
```

The package composition enriches `@itrocks/mysql` with the automatic maintenance behaviour. It uses the standard
[`@itrocks/compose`](https://github.com/itrocks-ts/compose) mechanism for enriching one module with another module's
features.

The `dataSource` entry above configures the project's main data source. You can instead create other MySQL data sources
as described in the [`@itrocks/mysql` documentation](https://github.com/itrocks-ts/mysql). Every data source based on
the composed `@itrocks/mysql` implementation is maintained automatically.

That is the complete setup. Keep changing and using persistent object classes through the usual it.rocks storage
operations; the required database changes are applied when an operation first needs them.

If an explicit MySQL transaction needs new tables or columns, select the affected columns before starting it.
A structure error on that query lets the maintainer create or extend the table. Inside the transaction, schema
errors propagate because MySQL DDL can implicitly commit.

## Use outside the it.rocks framework

The same integration principle can be used without `@itrocks/framework`:

1. Install [`@itrocks/mysql`](https://github.com/itrocks-ts/mysql) and a mixin-based composition system such as
   [`@itrocks/compose`](https://github.com/itrocks-ts/compose). A wrapper implementing the same API as `@itrocks/mysql`
   can be used instead.
2. Create the required `@itrocks/mysql` data sources as described in its
   [documentation](https://github.com/itrocks-ts/mysql). This package does not change how data sources are configured.
3. Install `@itrocks/mysql-maintainer` in the project.
4. Use the chosen composition system to enrich the `Mysql` implementation from `@itrocks/mysql` with the behaviour
   supplied by `@itrocks/mysql-maintainer`. Refer to the
   [`@itrocks/compose` documentation](https://github.com/itrocks-ts/compose) when using that package.
5. Use the MySQL data sources normally. Their operations now trigger automatic maintenance when the current database
   structure no longer supports the persistent object model.

The application integrator is responsible for performing the composition early enough and according to the chosen
composition system's loading rules.

## How it works

The package enriches the usual `Mysql` operations with the context required to identify the persistent classes involved.
Projection, search and count queries retain every root and related type supplied by the MySQL query graph.
Each connection stores that context with `AsyncLocalStorage`, so concurrent operations on different classes cannot
overwrite one another's maintenance target.
It intercepts MySQL errors that indicate a missing or outdated table, column, or foreign key, derives the expected
schema from the object model, applies the required structural changes, and retries the original operation.

When a model changes its table name, add `@FormerStore('previous_name')` from `@itrocks/store`. If the current
table is missing and exactly one previous table exists, maintenance renames that table before comparing its columns
with the model. This metadata applies to the model's own table.

For example, a read follows this simplified sequence:

1. The application reads an object through a MySQL data source as usual.
2. The enriched data source records the class being read and executes the SQL query.
3. If MySQL reports a supported structure error, the maintainer compares the database with the schema derived from
   that class and updates the affected table or relationship table.
4. The data source retries the same query and returns the read result to the application.

The exported classes that implement context tracking, error handling, schema updates, and retries are internal
mechanics of this integration. They are not a separate API that an application needs to call.

Schema updates include unique indexes declared with `@Unique` from
[`@itrocks/unique`](https://github.com/itrocks-ts/unique).

## Slow queries

On the first connection, the maintainer loads its threshold from `data-path/mysql-maintainer/indexed-read.ms` or
calibrates it on the server. It measures ten indexed lookups on an InnoDB temporary table of 1,000 rows after warming
the index.
The threshold is twice the median, capped at 10 ms. All MySQL data sources in the application share this threshold.

The maintainer reads individual statement timings from MySQL Performance Schema. Enable the
`events_statements_history` consumer and grant the application account read access to that table and permission
to create temporary tables for calibration. When a timing is unavailable, those queries are skipped by the analyser.

A successful query above the threshold can trigger index maintenance on a separate session. The maintainer
applies the indexes declared on the contextual classes and then runs `EXPLAIN`. It can add one non-unique index
for a single equality or a `LIKE` with a literal prefix on a single contextual table. The plan must estimate
a full scan of at least 1,000 rows with at most 10% passing the filter, and the column must lack a leading index.

Completed analyses are cached in memory for one hour or until schema maintenance changes the database.
The cache uses the SQL template and distinguishes `LIKE` parameters with and without a leading wildcard.
Analysis runs outside caller transactions and its outcome does not affect the result returned to the caller.

## Persistent model requirements

Date and datetime columns use `NOT NULL` and zero dates for empty values. When maintenance changes a legacy nullable
date column, it replaces existing null values with the matching zero date before executing the `ALTER TABLE`.
Already populated dates are preserved.

Automatic maintenance derives database structure from business classes and their reflection metadata. Those classes
must follow the it.rocks persistent object conventions, including the decorators and metadata used by its ORM packages.

The current implementation is strongly coupled to the it.rocks ORM ecosystem. Its
[`npm dependencies`](https://www.npmjs.com/package/@itrocks/mysql-maintainer?activeTab=dependencies) show the
reflection, storage, schema conversion, and schema diff modules involved. Outside a full it.rocks application, the
integrator must provide a compatible model and metadata environment in addition to the MySQL and composition
integrations described above.

## JSON storage and indexes

Property `@Store(false)` and explicit names are respected throughout the reflected schema. `@Store(JSON)` creates
a native JSON column. Scalar embedded `@Unique` fields create functional indexes; collection fields create
multi-valued indexes. Unique multi-valued indexes prevent duplicates across rows, not within a document.
One compound index may contain only one multi-valued key. String keys currently use `CHAR(255)`.

The same selective slow-query rules also recognise scalar JSON equality/prefix LIKE and JSON array membership.
The analyser validates paths and scalar types against contextual model metadata before adding an index.
Index introspection preserves expressions so repeated maintenance retains the existing JSON indexes.
These features target MySQL 8.0.17 or newer.
