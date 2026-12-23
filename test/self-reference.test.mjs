import assert                from 'node:assert/strict'
import { test }              from 'node:test'
import { mysqlDependsOn }    from '@itrocks/mysql'
import { sqlBuildDependsOn } from '@itrocks/sql-build'
import { sqlJoinDependsOn }  from '@itrocks/sql-join'
import { Store }             from '@itrocks/store'
import { storeOf }           from '@itrocks/store'
import { Contextual }        from '../cjs/contextual-connection.js'
import { Maintains }         from '../cjs/maintains.js'
import { MysqlMaintainer }   from '../cjs/mysql-maintainer.js'

class Part
{

	alternatives = []

	name = ''

}

Store('part')(Part)

const columns = {
	alternatives: { class: { type: Part }, multiple: true, name: 'alternatives', target: Part },
	name:         { class: { type: Part }, name: 'name' }
}

mysqlDependsOn({ storeOf })
sqlBuildDependsOn({ columnOf: property => property.name })
sqlJoinDependsOn({
	columnDefinitionsOf: () => columns,
	relationshipOf: () => ({
		leftColumn:   'id',
		multiplicity: 'many',
		optional:     true,
		rightColumn:  'id',
		through:      { leftColumn: 'part_id', rightColumn: 'related_id', table: 'part_part' }
	}),
	tableOf: storeOf
})

for (const operation of ['count', 'readCollectionIds', 'select']) {
	test(operation + ' creates a missing self-reference table and retries', async t => {
		const contexts = []
		const queries  = []
		let   exists   = false
		t.mock.method(MysqlMaintainer.prototype, 'updateTable', async () => false)
		const connection = await Contextual.prototype.applyTo({ query: async function(sql, values) {
			queries.push({ sql, values })
			if (sql.startsWith('SELECT 1 FROM information_schema')) return [{}]
			if (sql.startsWith('CREATE TABLE `part_part`')) {
				assert.equal(exists, false, 'the link table is created only once')
				exists = true
				return {}
			}
			assert.match(sql, /`part_part`/)
			contexts.push(this.contextStorage.getStore())
			if (!exists) {
				throw Object.assign(new Error("Table 'test.part_part' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' })
			}
			return sql.includes('COUNT(*)') ? [{ count: 0 }] : []
		} })
		const source = new Maintains({})
		source.connection = connection
		const criteria = { 'alternatives.name': 'Replacement' }
		const result   = (operation === 'select')
			? await source.select(Part, ['name'], criteria)
			: (operation === 'readCollectionIds')
			? await source.readCollectionIds(Object.assign(new Part(), { id: 1 }), 'alternatives', Part)
			: await source[operation](Part, criteria)

		if (operation === 'select') {
			assert.deepEqual(result.rows, [])
		}
		else {
			assert.deepEqual(result, (operation === 'count') ? 0 : [])
		}
		assert.equal(contexts.length, 2)
		if (operation !== 'readCollectionIds') {
			assert.deepEqual(contexts, [[Part], [Part]])
		}
		const [create] = queries.filter(({ sql }) => sql.startsWith('CREATE TABLE'))
		assert.ok(create.sql.includes('PRIMARY KEY (part_id, related_id)'))
		assert.ok(create.sql.includes('FOREIGN KEY (related_id) REFERENCES `part` (id)'))
		assert.deepEqual(queries[0], queries.at(-1))
		assert.equal(connection.contextStorage.getStore(), undefined)
	})
}

test('maintenance resolves a self-reference within a larger graph context', async t => {
	class Other
	{}
	Store('other')(Other)
	const links      = []
	const maintainer = new MysqlMaintainer({ query: async () => [{}] })
	t.mock.method(maintainer, 'updateTable', async () => false)
	t.mock.method(maintainer, 'createImplicitTable', async (left, right) => {
		links.push([left, right])
		return true
	})

	assert.equal(await maintainer.updateContextTables([Other, Part], 'part_part'), true)
	assert.deepEqual(links, [[Part, Part]])
})

test('maintenance leaves an unrelated missing table unresolved', async t => {
	const maintainer = new MysqlMaintainer({ query: async () => [{}] })
	const create     = t.mock.method(maintainer, 'createImplicitTable')
	t.mock.method(maintainer, 'updateTable', async () => false)

	assert.equal(await maintainer.updateContextTables([Part], 'other_other'), false)
	assert.equal(create.mock.callCount(), 0)
})
