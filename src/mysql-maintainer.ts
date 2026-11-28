import { ObjectOrType }    from '@itrocks/class-type'
import { Type }            from '@itrocks/class-type'
import { typeOf }          from '@itrocks/class-type'
import { joinTableName }   from '@itrocks/mysql'
import { MysqlToTable }    from '@itrocks/mysql-to-schema'
import { ReflectToTable }  from '@itrocks/reflect-to-schema'
import { Column }          from '@itrocks/schema'
import { Index }           from '@itrocks/schema'
import { IndexKey }        from '@itrocks/schema'
import { TableDiff }       from '@itrocks/schema-diff'
import { SchemaDiffMysql } from '@itrocks/schema-diff-mysql'
import { SchemaToMysql }   from '@itrocks/schema-to-mysql'
import { storeOf }         from '@itrocks/store'
import { Connection }      from 'mariadb'
import { QueryOptions }    from 'mariadb'
import { SqlError }        from 'mariadb'
import { Context }         from './contextual-connection'

export { Maintains } from './maintains'

export const DEBUG = false

const DELETION = false

export class MysqlMaintainer
{

	constructor(public connection: Connection)
	{
	}

	async addQueryIndex(table: string, column: string, name: string)
	{
		const current = await new MysqlToTable(this.connection).convert(table)
		if (!current.columns.some(field => field.name === column)) return false
		if (current.indexes.some(index => (index.keys[0]?.columnName === column) || (index.name === name))) return false

		const ddl   = new SchemaDiffMysql()
		const index = new Index(name, new IndexKey(column))
		await this.connection.query(`${ddl.tableSql(current)}\nADD ${ddl.indexSql(index)}`)

		return true
	}

	async createImplicitTable(type1: ObjectOrType, type2: ObjectOrType)
	{
		const joinTable = this.implicitTableName(type1, type2)
		const table1    = storeOf(type1)
		const table2    = storeOf(type2)

		const query = `CREATE TABLE \`${joinTable}\` (
${table1}_id int unsigned NOT NULL,
${table2}_id int unsigned NOT NULL,
PRIMARY KEY (${table1}_id, ${table2}_id),
CONSTRAINT \`${joinTable}.${table1}_id\` FOREIGN KEY (${table1}_id) REFERENCES \`${table1}\` (id) ON DELETE CASCADE ON UPDATE CASCADE,
CONSTRAINT \`${joinTable}.${table2}_id\` FOREIGN KEY (${table2}_id) REFERENCES \`${table2}\` (id) ON DELETE CASCADE ON UPDATE CASCADE
)`
		await this.connection.query(query)

		return true
	}

	async createTable(type: Type)
	{
		const tableName = storeOf(type)
		if (!tableName) {
			throw 'No table name for type'
		}

		const tableSchema   = new ReflectToTable().convert(type)
		const schemaToMysql = new SchemaToMysql()
		const sql           = schemaToMysql.sql(tableSchema)
		await this.connection.query(sql)

		return true
	}

	implicitTableName(type1: ObjectOrType, type2: ObjectOrType)
	{
		const table1 = storeOf(type1)
		const table2 = storeOf(type2)
		if (!table1 || !table2) {
			throw 'Collection objects are not stored'
		}
		return joinTableName(table1, table2)
	}

	async manageError(error: SqlError, context: Context, _sql: string | QueryOptions, _values: any[])
	{
		if (DEBUG) console.log('MAINTAINER: manageError', error)
		switch (error.code) {
			case 'ER_BAD_FIELD_ERROR':
			case 'ER_CANNOT_ADD_FOREIGN':
				return this.updateContextTables(context)
			case 'ER_NO_SUCH_TABLE':
				const tableName = /Table '.*?\.(.*?)'/.exec(error.message)?.[1]
				return this.updateContextTables(context, tableName)
		}
		return false
	}

	async updateContextIndexes(context: Context, changed: () => void)
	{
		const contexts = Array.isArray(context) ? context : [context]
		const ddl      = new SchemaDiffMysql()
		const types    = new Set(contexts.map(value => typeOf(value)))
		for (const type of types) {
			const tableName = storeOf(type)
			if (!tableName) continue

			const reader  = new MysqlToTable(this.connection)
			const current = await reader.convert(tableName)
			if (!current.columns.length) continue

			const model   = new ReflectToTable().convert(type)
			const columns = new Set(current.columns.map(column => column.name))
			model.indexes = model.indexes.filter(index => index.keys.every(key => columns.has(key.columnName)))
			reader.normalize(model)

			const sql = ddl.alterIndexesSql(new TableDiff(current, model))
			if (!sql) continue

			await this.connection.query(`${ddl.tableSql(current)}\n${sql}`)
			changed()
		}
	}

	async updateContextTables(context: Context, tableName?: string): Promise<boolean>
	{
		let   result = false
		const contexts: ObjectOrType[] = Array.isArray(context) ? context : [context]
		for (const context of contexts) {
			const type      = typeOf(context)
			const tableName = storeOf(type)
			if (!tableName) {
				throw 'No table name for type'
			}
			const exists = (await this.connection.query('SHOW TABLES LIKE ?', tableName)) as Array<any>
			result = await (exists.length ? this.updateTable(type) : this.createTable(type)) || result
		}
		if (tableName) {
			for (let left = 0; left < contexts.length; left ++) {
				for (let right = left + 1; right < contexts.length; right ++) {
					if (this.implicitTableName(contexts[left], contexts[right]) !== tableName) continue
					result = await this.createImplicitTable(contexts[left], contexts[right]) || result
				}
			}
		}
		return result
	}

	async updateTable(type: Type): Promise<boolean>
	{
		const tableName = storeOf(type)
		if (!tableName) {
			throw 'No table name for type'
		}

		const classTable = new ReflectToTable().convert(type)
		new MysqlToTable(this.connection).normalize(classTable)
		const mysqlTable = await ((new MysqlToTable(this.connection)).convert(tableName))

		const schemaDiff = new TableDiff(mysqlTable, classTable)

		if (
			!schemaDiff.additions.length
			&& !schemaDiff.changes.length
			&& (!schemaDiff.deletions.length || !DELETION)
			&& !schemaDiff.tableChanges()
		) {
			return false
		}

		const schemaDiffMysql = new SchemaDiffMysql()
		const sql = schemaDiffMysql.sql(schemaDiff, DELETION)

		for (const change of schemaDiff.changes) {
			const source = change.source
			const target = change.target
			if (!(source instanceof Column) || !(target instanceof Column) || !source.canBeNull
				|| !['date', 'datetime'].includes(target.type.name)) continue
			const column = '`' + source.name.replaceAll('`', '``') + '`'
			const empty  = (target.type.name === 'date') ? '0000-00-00' : '0000-00-00 00:00:00'
			const table  = '`' + tableName.replaceAll('`', '``') + '`'
			await this.connection.query(`UPDATE ${table} SET ${column} = ? WHERE ${column} <=> NULL`, [empty])
		}

		await this.connection.query(sql)

		return true
	}

}
