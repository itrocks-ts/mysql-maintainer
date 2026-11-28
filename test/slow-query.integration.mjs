import { setDataPath }  from '@itrocks/data-path'
import { Store }        from '@itrocks/store'
import { Unique }       from '@itrocks/unique'
import assert           from 'node:assert/strict'
import { mkdtemp }      from 'node:fs/promises'
import { readdir }      from 'node:fs/promises'
import { readFile }     from 'node:fs/promises'
import { rm }           from 'node:fs/promises'
import { tmpdir }       from 'node:os'
import { join }         from 'node:path'
import { test }         from 'node:test'
import { setTimeout }   from 'node:timers/promises'
import { Maintains }    from '../cjs/mysql-maintainer.js'
import { UniqueRecord } from './unique-record.fixture.mjs'

const config = {
	database:   process.env.ITROCKS_MYSQL_DATABASE,
	host:       process.env.ITROCKS_MYSQL_HOST,
	password:   process.env.ITROCKS_MYSQL_PASSWORD,
	port:       Number(process.env.ITROCKS_MYSQL_PORT || 3306),
	socketPath: process.env.ITROCKS_MYSQL_SOCKET,
	user:       process.env.ITROCKS_MYSQL_USER
}

test('calibrates indexed reads and adds declared and inferred indexes for a slow selective lookup', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'mysql-maintainer-slow-'))
	const source    = new Maintains(config)
	const table     = `slow_test_${process.pid}`

	Store(table)(UniqueRecord)
	Unique()(UniqueRecord.prototype, 'naturalKey')
	setDataPath(directory)

	try {
		const connection = await source.connect()
		const data       = join(directory, 'mysql-maintainer')
		assert.deepEqual(await readdir(data), ['indexed-read.ms'])
		const threshold  = Number(await readFile(join(data, 'indexed-read.ms'), 'utf8'))
		assert.ok((threshold > 0) && (threshold <= 10))

		await connection.query(
			`CREATE TABLE ${table} (id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
label VARCHAR(255) NOT NULL, natural_key VARCHAR(255) NOT NULL) ENGINE=InnoDB`
		)
		const records = Array.from({ length: 2_000 }, (_, index) => [`label${index}`, `key${index}`])
		await connection.batch(`INSERT INTO ${table} (label, natural_key) VALUES (?, ?)`, records)

		const sql   = `SELECT SLEEP(0.025) AS wait_result FROM ${table} AS t WHERE t.label = ?`
		const [row] = await connection.run(UniqueRecord, () => connection.query(sql, ['label100']))
		assert.equal(Number(row.wait_result), 0)

		let indexes = []
		for (let attempt = 0; attempt < 50; attempt ++) {
			indexes = await connection.query(`SHOW INDEX FROM ${table}`)
			if (indexes.some(index => index.Column_name === 'label')) break
			await setTimeout(50)
		}
		assert.ok(indexes.some(index => (index.Column_name === 'natural_key') && (Number(index.Non_unique) === 0)))
		assert.ok(indexes.some(index => (index.Column_name === 'label') && (Number(index.Non_unique) === 1)))
	}
	finally {
		await source.connection?.query(`DROP TABLE IF EXISTS ${table}`)
		await source.close()
		await rm(directory, { force: true, recursive: true })
		setDataPath()
	}
})
