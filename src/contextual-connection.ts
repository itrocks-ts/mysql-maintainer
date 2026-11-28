import { ObjectOrType }        from '@itrocks/class-type'
import { Type }                from '@itrocks/class-type'
import { Connection }          from 'mariadb'
import { QueryOptions }        from 'mariadb'
import { SqlError }            from 'mariadb'
import { AsyncLocalStorage }   from 'node:async_hooks'
import { DEBUG }               from './mysql-maintainer'
import { MysqlMaintainer }     from './mysql-maintainer'
import { safeDriverErrorCode } from './safe-error-code'
import type { SlowQueries }    from './slow-query'

const MANAGED_ERROR_CODES = ['ER_BAD_FIELD_ERROR', 'ER_CANNOT_ADD_FOREIGN', 'ER_NO_SUCH_TABLE']

export type Context = ObjectOrType | ObjectOrType[]

export class Contextual implements Partial<Connection>
{

  [x: number]: (() => Promise<void>) | undefined

	contextStorage = new AsyncLocalStorage<Context>()

	errorCount: Record<string, Record<string, Array<number>>> = {}

	slowQueries?: SlowQueries

	superQuery: <T = any>(sql: string | QueryOptions, values?: any) => Promise<T> = () => new Promise(() => {})

	inTransaction = () => false

	async applyTo(connection: ContextualConnection, inTransaction = () => false, slowQueries?: SlowQueries)
	{
		connection.contextStorage      = new AsyncLocalStorage()
		connection.errorCount          = {}
		connection.incrementErrorCount = Contextual.prototype.incrementErrorCount
		connection.isSqlError          = Contextual.prototype.isSqlError
		connection.inTransaction       = inTransaction
		connection.run                 = Contextual.prototype.run
		connection.slowQueries         = slowQueries
		connection.superQuery          = connection.query
		connection.query               = Contextual.prototype.query
		return connection
	}

	incrementErrorCount(sql: string, error: any): this is Connection
	{
		if (!this.errorCount[sql]) {
			this.errorCount[sql] = {}
		}
		if (!this.errorCount[sql][error.message]) {
			this.errorCount[sql][error.message] = []
		}
		const errors = this.errorCount[sql][error.message]
		errors.push(new Date().getTime())
		console.warn('[@itrocks/mysql-maintainer] Schema maintenance attempt', {
			attempt: errors.length,
			code:    safeDriverErrorCode(error)
		})
		return true
	}

	isSqlError(error: any): error is SqlError
	{
		return (typeof error === 'object') && !!(error as SqlError).code
	}

	async query<T = any>(sql: string | QueryOptions, values?: any): Promise<T>
	{
		const context = this.contextStorage.getStore()
		const monitor = this.slowQueries
		const sample  = (context && !this.inTransaction() && (typeof sql === 'string'))
			? monitor?.sample(sql)
			: undefined
		let   result: T

		try {
			if (DEBUG) console.log(sql, values)
			result = await this.superQuery<T>(sample ? `${sample.marker}${sql}` : sql, values)
		}
		catch (error) {
			if (this.inTransaction() || !this.isSqlError(error) || !MANAGED_ERROR_CODES.includes(error.code!)) {
				if (DEBUG) console.log('MAINTAINER: throw', error)
				throw error
			}
			sql = (typeof sql === 'object') ? sql.sql : sql
			if (
				this.incrementErrorCount(sql, error)
				&& (this.errorCount[sql][error.message].length < 5)
				&& await new MysqlMaintainer(this).manageError(error, this.contextStorage.getStore()!, sql, values)
			) {
				monitor?.invalidate()
				return this.query(sql, values)
			}
			if (DEBUG) console.log('MAINTAINER: throw (2)', error)
			throw error
		}
		if (sample && context && !this.inTransaction() && (typeof sql === 'string')) {
			void monitor?.consider(context, this.superQuery.bind(this), sql, values, sample)
		}

		return result
	}

	run<T>(context: Context, operation: () => Promise<T>): Promise<T>
	{
		return this.contextStorage.run(context, operation)
	}

}

export type ContextualConnection = Connection & Contextual
