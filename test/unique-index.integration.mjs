import assert             from 'node:assert/strict'
import { test }           from 'node:test'
import mariadb            from 'mariadb'
import { mysqlDependsOn } from '@itrocks/mysql'
import { toColumn }       from '@itrocks/rename'
import { Store }          from '@itrocks/store'
import { storeOf }        from '@itrocks/store'
import { Unique }         from '@itrocks/unique'
import { Maintains }      from '../cjs/mysql-maintainer.js'
import { UniqueRecord }   from './unique-record.fixture.mjs'

const config = {
	database:   process.env.ITROCKS_MYSQL_DATABASE,
	host:       process.env.ITROCKS_MYSQL_HOST,
	password:   process.env.ITROCKS_MYSQL_PASSWORD,
	port:       Number(process.env.ITROCKS_MYSQL_PORT || 3306),
	socketPath: process.env.ITROCKS_MYSQL_SOCKET,
	user:       process.env.ITROCKS_MYSQL_USER
}

const indexName = 'natural_key'
const suffix    = `${process.pid}_${Date.now()}`
const tableName = `maintainer_unique_${suffix}`

Store(tableName)(UniqueRecord)
Unique()(UniqueRecord.prototype, 'naturalKey')
mysqlDependsOn({ columnOf: toColumn, storeOf })

test('une erreur de structure déclenche la mise à jour des index @Unique', async () => {
	assert.ok(config.database, 'ITROCKS_MYSQL_DATABASE doit être renseignée')
	assert.ok(config.host || config.socketPath, 'ITROCKS_MYSQL_HOST ou ITROCKS_MYSQL_SOCKET doit être renseignée')
	assert.ok(config.user, 'ITROCKS_MYSQL_USER doit être renseignée')

	const administrative = await mariadb.createConnection({ ...config, allowPublicKeyRetrieval: true })
	const source         = new Maintains(config)
	try {
		await administrative.query(
			`CREATE TABLE \`${tableName}\` (
				\`id\` int unsigned NOT NULL AUTO_INCREMENT,
				\`label\` varchar(255) NOT NULL,
				\`natural_key\` varchar(255) NOT NULL,
				PRIMARY KEY (\`id\`),
				INDEX \`${indexName}\` (\`natural_key\`)
			)`
		)
		const record = await source.insert(new UniqueRecord('first'))
		record.naturalKey = 'updated'
		await source.update(record)
		assert.equal(await nonUnique(administrative), 1)

		await administrative.query(`ALTER TABLE \`${tableName}\` DROP COLUMN \`label\``)
		const saved = await source.insert(new UniqueRecord('second'))
		assert.ok(saved.id)
		assert.equal(await nonUnique(administrative), 0)
	}
	finally {
		await source.close()
		await administrative.query(`DROP TABLE IF EXISTS \`${tableName}\``)
		await administrative.end()
	}
})

async function nonUnique(connection)
{
	const rows = await connection.query(
		`SELECT NON_UNIQUE non_unique
		FROM information_schema.statistics
		WHERE table_schema = DATABASE()
		AND table_name = ?
		AND index_name = ?`,
		[tableName, indexName]
	)
	assert.equal(rows.length, 1)
	return Number(rows[0].non_unique)
}
