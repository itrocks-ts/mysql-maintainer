import assert                          from 'node:assert/strict'
import { setImmediate as immediate }   from 'node:timers/promises'
import { test }                        from 'node:test'
import { Store }                       from '@itrocks/store'
import { Unique }                      from '@itrocks/unique'
import { Contextual }                  from '../cjs/contextual-connection.js'
import { Maintains }                   from '../cjs/maintains.js'

class PlainRecord
{
	constructor(value = '')
	{
		this.value = value
	}
}

Store('plain_record')(PlainRecord)

class OtherPlainRecord
{
	constructor(value = '')
	{
		this.value = value
	}
}

Store('other_plain_record')(OtherPlainRecord)

class UniqueRecord
{
	constructor(key = '')
	{
		this.key = key
	}
}

Store('unique_record')(UniqueRecord)
Unique()(UniqueRecord.prototype, 'key')

function dataSource(connection)
{
	const source = new Maintains({ database: '', host: '', password: '', user: '' })
	source.connection = connection
	return source
}

async function fakeConnection(query = async sql => {
	return sql.startsWith('INSERT') ? { insertId: 1 } : []
}) {
	return Contextual.prototype.applyTo({ query })
}

test('les écritures réussies avec @Unique ne consultent pas le schéma', async () => {
	const queries    = []
	const connection = await fakeConnection(async sql => {
		queries.push(sql)
		return sql.startsWith('INSERT') ? { insertId: 1 } : []
	})
	const source = dataSource(connection)
	const record = await source.insert(new UniqueRecord('first'))
	record.key = 'second'
	await source.update(record)

	assert.deepEqual(queries.map(sql => sql.split(' ')[0]), ['INSERT', 'UPDATE'])
})

test('deux classes écrites en concurrence conservent chacune leur contexte asynchrone', async () => {
	const observed = []
	let connection
	connection = await fakeConnection(async sql => {
		const before = connection.contextStorage.getStore()
		await immediate()
		observed.push({ after: connection.contextStorage.getStore(), before, sql })
		return { insertId: 1 }
	})
	const source = dataSource(connection)

	await Promise.all([
		source.insert(new PlainRecord('first')),
		source.insert(new OtherPlainRecord('second'))
	])

	assert.deepEqual(observed.map(({ after, before, sql }) => ({
		after:  after.constructor.name,
		before: before.constructor.name,
		table:  /`([^`]+)`/.exec(sql)[1]
	})).sort((left, right) => left.table.localeCompare(right.table)), [
		{ after: 'OtherPlainRecord', before: 'OtherPlainRecord', table: 'otherplainrecord' },
		{ after: 'PlainRecord', before: 'PlainRecord', table: 'plainrecord' }
	])
	assert.equal(connection.contextStorage.getStore(), undefined)
})

test('le contexte est retiré quand une opération SQL échoue', async () => {
	const connection = await fakeConnection(async () => {
		throw new Error('driver failure')
	})
	const source = dataSource(connection)

	await assert.rejects(source.deleteId(PlainRecord, 1), /driver failure/)
	assert.equal(connection.contextStorage.getStore(), undefined)
})
