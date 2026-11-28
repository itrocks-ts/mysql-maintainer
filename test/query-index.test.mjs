import assert           from 'node:assert/strict'
import { mkdtemp }      from 'node:fs/promises'
import { rm }           from 'node:fs/promises'
import { writeFile }    from 'node:fs/promises'
import { tmpdir }       from 'node:os'
import { join }         from 'node:path'
import { performance }  from 'node:perf_hooks'
import { test }         from 'node:test'
import { likeVariants } from '../cjs/query-index.js'
import { queryIndex }   from '../cjs/query-index.js'
import { queryTokens }  from '../cjs/query-index.js'
import { SlowQueries }  from '../cjs/slow-query.js'

test('reuses the saved threshold and analyses each slow LIKE variant once until invalidated', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'mysql-maintainer-threshold-'))
	const file      = join(directory, 'threshold.ms')
	const monitor   = new SlowQueries({}, file)
	const analysed  = []
	monitor.analyse = async (_context, _sql, _values, _tokens, variants) => analysed.push(variants)

	try {
		await writeFile(file, '2\n')
		await monitor.start(() => assert.fail('Calibration already exists'))
		await rm(file)
		const other = new SlowQueries({ database: 'other' }, file)
		await other.start(() => assert.fail('The application threshold is already loaded'))
		assert.ok(other.sample('SELECT 1'))

		const sql = 'SELECT id FROM entries WHERE label LIKE ?'
		const run = (pattern, nanoseconds = 5_000_000) => monitor.consider(
			{}, async () => [{ lockTime: 0, sqlMode: '', timerWait: nanoseconds * 1_000 }],
			sql, [pattern], { marker: 'probe', started: performance.now() - 20 }
		)

		await run('quick%', 1_000_000)
		assert.equal(analysed.length, 0)
		await Promise.all([run('abc%'), run('def%')])
		await run('%abc')
		await run('_def')
		assert.deepEqual(analysed, [['0:prefix'], ['0:wildcard']])

		monitor.invalidate()
		await run('abc%')
		assert.equal(analysed.length, 3)
	}
	finally {
		await rm(directory, { force: true, recursive: true })
	}
})

test('selects one clear predicate on a selective full scan', () => {
	const scan     = { filtered: 5, rows: 1_000, table: 't', type: 'ALL' }
	const sql      = 'SELECT t.id FROM entries AS t WHERE t.label LIKE ? ORDER BY t.id'
	const multiple = queryTokens(sql.replace(' ORDER BY', ' AND t.id = ? ORDER BY'))

	assert.deepEqual(queryIndex(queryTokens(sql), [scan], ['0:prefix']), { column: 'label', table: 'entries' })
	assert.equal(queryIndex(queryTokens(sql), [scan], ['0:wildcard']), undefined)
	assert.equal(queryIndex(queryTokens(sql), [{ ...scan, filtered: 80 }], ['0:prefix']), undefined)
	assert.equal(queryIndex(multiple, [scan], ['0:prefix']), undefined)
})

test('separates leading LIKE wildcards by parameter and honours escapes', () => {
	const tokens = queryTokens(`SELECT '?', id FROM entries WHERE a = ? AND b LIKE ? AND c LIKE ? ESCAPE '!'`)
	const values = [1, '%suffix', '!_literal%']

	assert.deepEqual(likeVariants(tokens, values, true), ['1:wildcard', '2:prefix'])
	assert.deepEqual(likeVariants(queryTokens('SELECT id FROM entries WHERE b LIKE ?'), ['\\_%'], true), ['0:prefix'])
})
