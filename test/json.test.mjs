import assert          from 'node:assert/strict'
import { test }        from 'node:test'
import { queryIndex }  from '../cjs/query-index.js'
import { queryTokens } from '../cjs/query-index.js'

const plan = [{ filtered: 5, rows: 1000, table: 't', type: 'ALL' }]

test('slow membership predicates produce multi-valued JSON index metadata', () =>
{
	const sql       = 'SELECT t.id FROM entries AS t WHERE ? MEMBER OF (JSON_EXTRACT(t.items, \'$[*]."code"\'))'
	const candidate = queryIndex(queryTokens(sql), plan, [])
	assert.deepEqual(candidate.key.json, { path: ['*', 'code'], type: 'string', array: true })
	assert.equal(queryIndex(queryTokens(sql + ' OR t.id = ?'), plan, []), undefined)
})

test('slow scalar JSON predicates produce functional index metadata', () =>
{
	const expression = 'CAST(JSON_UNQUOTE(JSON_EXTRACT(t.detail, \'$."code"\')) AS CHAR(255))'
	const sql        = 'SELECT t.id FROM entries AS t WHERE ' + expression + ' = ?'
	const candidate  = queryIndex(queryTokens(sql), plan, [])
	assert.equal(candidate.table, 'entries')
	assert.equal(candidate.column, 'detail')
	assert.deepEqual(candidate.key.json, { path: ['code'], type: 'string', array: false })
	assert.equal(queryIndex(queryTokens(sql + ' AND t.id = ?'), plan, []), undefined)
	assert.equal(queryIndex(queryTokens(sql.replace('t.detail', 'other.detail')), plan, []), undefined)
	assert.equal(queryIndex(queryTokens(sql.replace(' = ?', ' LIKE ?')), plan, []), undefined)
	assert.ok(queryIndex(queryTokens(sql.replace(' = ?', ' LIKE ?')), plan, ['0:prefix']))
})
