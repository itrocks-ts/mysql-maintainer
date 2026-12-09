import assert              from 'node:assert/strict'
import { test }            from 'node:test'
import { FormerStore }     from '@itrocks/store'
import { Store }           from '@itrocks/store'
import { MysqlMaintainer } from '@itrocks/mysql-maintainer'

class Record
{}

FormerStore('older_record', 'previous_record')(Record)
Store('current_record')(Record)

function fixture(initialTables, concurrent = false)
{
	const tables = new Set(initialTables)
	const writes = []
	const maintainer = new MysqlMaintainer({
		query: async (sql, values) => {
			if (sql.startsWith('SELECT ')) return tables.has(values[0]) ? [{}] : []
			assert.equal(sql, 'RENAME TABLE `previous_record` TO `current_record`')
			tables.delete('previous_record')
			tables.add('current_record')
			writes.push('rename')
			if (concurrent) throw Object.assign(new Error(), { code: 'ER_NO_SUCH_TABLE' })
		}
	})
	maintainer.createTable = async () => { writes.push('create'); return true }
	maintainer.updateTable = async () => { writes.push('update'); return false }
	return { maintainer, writes }
}

test('maintenance keeps an existing table when its model changes store name', async () => {
	for (const concurrent of [false, true]) {
		const { maintainer, writes } = fixture(['previous_record'], concurrent)
		assert.equal(await maintainer.updateContextTables(Record, 'current_record'), true)
		assert.deepEqual(writes, ['rename', 'update'])
		assert.equal(await maintainer.updateContextTables(Record), false)
		assert.deepEqual(writes, ['rename', 'update', 'update'])
	}
})

test('maintenance creates a fresh table and rejects ambiguous former tables', async () => {
	const fresh = fixture([])
	assert.equal(await fresh.maintainer.updateContextTables(Record), true)
	assert.deepEqual(fresh.writes, ['create'])

	const ambiguous = fixture(['older_record', 'previous_record'])
	await assert.rejects(ambiguous.maintainer.updateContextTables(Record), /Multiple previous tables/)
	assert.deepEqual(ambiguous.writes, [])
})
