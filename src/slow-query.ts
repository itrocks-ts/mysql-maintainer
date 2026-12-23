import { typeOf }                from '@itrocks/class-type'
import { dataPath }              from '@itrocks/data-path'
import { storeOf }               from '@itrocks/store'
import type { Connection }       from 'mariadb'
import type { ConnectionConfig } from 'mariadb'
import { createConnection }      from 'mariadb'
import { createHash }            from 'node:crypto'
import { randomBytes }           from 'node:crypto'
import { randomUUID }            from 'node:crypto'
import { mkdir }                 from 'node:fs/promises'
import { readFile }              from 'node:fs/promises'
import { rename }                from 'node:fs/promises'
import { rm }                    from 'node:fs/promises'
import { writeFile }             from 'node:fs/promises'
import { dirname }               from 'node:path'
import { performance }           from 'node:perf_hooks'
import type { Context }          from './contextual-connection'
import { contextualJsonKey }     from './json'
import { MysqlMaintainer }       from './mysql-maintainer'
import { likeVariants }          from './query-index'
import { queryIndex }            from './query-index'
import { queryTokens }           from './query-index'

type Query = Connection['query']
type Sample = { marker: string, started: number }
type Timing = { lockTime: number | bigint, sqlMode: string, timerWait: number | bigint | null }

const cacheLifetime    = 60 * 60 * 1_000
const cacheSize        = 1_024
const calibrationTable = '_itrocks_read_calibration'
const maxThreshold     = 10
const monitors         = new WeakMap<ConnectionConfig, SlowQueries>()
const processMarker    = randomUUID()
let   sequence         = 0
const thresholds       = new Map<string, Promise<number | undefined>>()

async function calibrate(query: Query)
{
	await query(
		`CREATE TEMPORARY TABLE ${calibrationTable} (probe VARCHAR(32) NOT NULL, INDEX probe_prefix (probe(10)))
ENGINE =InnoDB`
	)
	try {
		const values = Array.from({ length: 1_000 }, () => randomBytes(16).toString('hex'))
		const rows   = Array(1_000).fill('(?)').join(', ')
		const select = `SELECT probe FROM ${calibrationTable} FORCE INDEX (probe_prefix) WHERE probe = ?`

		await query(`INSERT INTO ${calibrationTable} (probe) VALUES ${rows}`, values)
		await query(select, [values.at(-1)])

		const measurements = []
		for (let index = 0;index < 10;index ++) {
			const sample = marker()
			await query(`${sample}${select}`, [values[index * 100]])
			const timing = await readTiming(query, sample)
			if (!timing) return undefined
			measurements.push(timing.elapsed)
		}
		measurements.sort((left, right) => left - right)
		const median = (measurements[4] + measurements[5]) / 2
		return (median > 0)
			? Math.min(2 * median, maxThreshold)
			: undefined
	}
	finally {
		await query(`DROP TEMPORARY TABLE ${calibrationTable}`)
	}
}

function marker()
{
	return `/* itrocks:${processMarker}:${++sequence} */ `
}

async function readTiming(query: Query, sample: string)
{
	const [timing] = await query<Timing[]>(
		`SELECT TIMER_WAIT AS timerWait, LOCK_TIME AS lockTime, @@SESSION.sql_mode AS sqlMode
FROM performance_schema.events_statements_history
WHERE THREAD_ID = PS_CURRENT_THREAD_ID() AND LEFT(SQL_TEXT, ?) = ?`,
		[sample.length, sample]
	)
	if (timing?.timerWait == null) return undefined

	return {
		backslashEscapes: !timing.sqlMode.split(',').includes('NO_BACKSLASH_ESCAPES'),
		elapsed:          Math.max(0, Number(timing.timerWait) - Number(timing.lockTime)) / 1e9
	}
}

async function saveThreshold(path: string, threshold: number)
{
	const temporary = `${path}.${randomUUID()}`
	try {
		await mkdir(dirname(path), { recursive: true })
		await writeFile(temporary, `${threshold}\n`)
		await rename(temporary, path)
	}
	finally {
		await rm(temporary, { force: true })
	}
}

export function slowQueries(config: ConnectionConfig)
{
	let monitor = monitors.get(config)
	if (monitor) return monitor

	monitor = new SlowQueries(config, dataPath('mysql-maintainer', 'indexed-read.ms'))
	monitors.set(config, monitor)

	return monitor
}

export class SlowQueries
{

	private readonly examined = new Map<string, number>()

	private readonly pending = new Set<string>()

	private queue = Promise.resolve()

	private threshold?: number

	constructor(private readonly config: ConnectionConfig, private readonly path: string) {}

	private async analyse(context: Context, sql: string, values: any, tokens: string[], variants: string[])
	{
		// Use a separate session so index DDL cannot commit a caller's transaction.
		const connection = await createConnection({ ...this.config, multipleStatements: false })
		try {
			await connection.query('SET SESSION lock_wait_timeout = 1')
			const maintainer = new MysqlMaintainer(connection)
			await maintainer.updateContextIndexes(context, () => this.invalidate())
			const plan      = await connection.query(`EXPLAIN ${sql}`, values)
			const candidate = queryIndex(tokens, plan, variants)
			if (!candidate) return
			if (candidate.key && !contextualJsonKey(context, candidate.table, candidate.key)) return

			const types = Array.isArray(context) ? context : [context]
			if (!types.some(type => storeOf(typeOf(type)) === candidate.table)) return

			const hash = createHash('sha256').update(candidate.key?.expression ?? candidate.column).digest('hex').slice(0, 24)
			const name = `itrocks_query_${hash}`
			if (await maintainer.addQueryIndex(candidate.table, candidate.column, name, candidate.key)) {
				this.invalidate()
			}
		}
		finally {
			await connection.end()
		}
	}

	async consider(context: Context, query: Query, sql: string, values: any, sample: Sample)
	{
		const threshold = this.threshold
		if ((threshold === undefined) || (performance.now() - sample.started <= threshold)) return

		const tokens = queryTokens(sql)
		if (tokens.includes(';') || tokens.some(token => token.startsWith('/*!'))) return
		try {
			const timing = await readTiming(query, sample.marker)
			if (!timing || (timing.elapsed <= threshold)) return

			const variants = likeVariants(tokens, Array.isArray(values) ? values : [], timing.backslashEscapes)
			const key      = JSON.stringify([sql, variants])
			if (this.pending.has(key) || ((this.examined.get(key) ?? 0) > Date.now())) return
			if (this.pending.size >= 32) return

			this.pending.add(key)
			const task = this.queue.then(async () => {
				await this.analyse(context, sql, values, tokens, variants)
				this.examined.delete(key)
				if (this.examined.size >= cacheSize) {
					this.examined.delete(this.examined.keys().next().value!)
				}
				this.examined.set(key, Date.now() + cacheLifetime)
			})
			this.queue = task.catch(() => {})
			await task.finally(() => this.pending.delete(key))
		}
		catch {
			// Measurement and index maintenance are best effort after a successful application query.
		}
	}

	private async initialise(query: Query)
	{
		const saved = Number(await readFile(this.path, 'utf8').catch(() => ''))
		if ((saved > 0) && (saved <= maxThreshold)) return saved

		const threshold = await calibrate(query).catch(() => undefined)
		if (threshold !== undefined) {
			await saveThreshold(this.path, threshold).catch(() => {})
		}

		return threshold
	}

	invalidate()
	{
		this.examined.clear()
	}

	sample(sql: string)
	{
		if ((this.threshold === undefined) || !/^\s*(SELECT|UPDATE|DELETE|INSERT)\b/i.test(sql)) return

		return { marker: marker(), started: performance.now() }
	}

	async start(query: Query)
	{
		let starting = thresholds.get(this.path)
		if (!starting) {
			starting = this.initialise(query)
			thresholds.set(this.path, starting)
		}

		this.threshold = await starting
	}

}
