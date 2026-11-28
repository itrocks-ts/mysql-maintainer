import { ObjectOrType }         from '@itrocks/class-type'
import { Type }                 from '@itrocks/class-type'
import { Mysql }                from '@itrocks/mysql'
import { ReflectProperty }      from '@itrocks/reflect'
import { SqlQuery }             from '@itrocks/sql-build'
import { Entity }               from '@itrocks/storage'
import { Identifier }           from '@itrocks/storage'
import { Options }              from '@itrocks/storage'
import { SearchType }           from '@itrocks/storage'
import { Context }              from './contextual-connection'
import { Contextual }           from './contextual-connection'
import { ContextualConnection } from './contextual-connection'
import { slowQueries }          from './slow-query'

export class Maintains extends Mysql
{

	override get connection(): ContextualConnection | undefined
	{
		return super.connection as ContextualConnection | undefined
	}

	override set connection(connection: ContextualConnection | undefined)
	{
		super.connection = connection
	}

	async connect()
	{
		const monitor    = slowQueries(this.config)
		const connection = await Contextual.prototype.applyTo(
			await super.connect() as ContextualConnection, () => this.inTransaction, monitor
		)
		await monitor.start(connection.superQuery.bind(connection))

		return connection
	}

	async deleteRelatedId<T extends Entity>(object: T, property: keyof T, id: Identifier)
	{
		return this.withContext(object, () => super.deleteRelatedId(object, property, id))
	}

	async insert<T extends object>(object: T)
	{
		return this.withContext(object, () => super.insert(object))
	}

	async insertRelatedId<T extends Entity>(object: T, property: keyof T, id: Identifier)
	{
		return this.withContext(object, () => super.insertRelatedId(object, property, id))
	}

	protected async querySelection<T extends object>(query: SqlQuery, types: readonly Type[]): Promise<T[]>
	{
		return this.withContext([...types], () => super.querySelection<T>(query, types))
	}

	async read<T extends object>(type: Type<T>, id: Identifier)
	{
		return this.withContext(type, () => super.read(type, id))
	}

	async readCollection<T extends object, PT extends object>(object: Entity<T>, property: keyof T, type?: Type<PT>)
	{
		type ??= new ReflectProperty(object, property).collectionType.elementType.type as Type<PT>
		return this.withContext([object, type], () => super.readCollection(object, property, type))
	}

	async readCollectionIds<T extends object, PT extends object>(object: Entity<T>, property: keyof T, type?: Type<PT>)
	{
		type ??= new ReflectProperty(object, property).collectionType.elementType.type as Type<PT>
		return this.withContext([object, type], () => super.readCollectionIds(object, property, type))
	}

	async readMultiple<T extends object>(type: Type<T>, ids: Identifier[])
	{
		return this.withContext(type, () => super.readMultiple(type, ids))
	}

	protected override async remove<T extends object>(type: ObjectOrType<T>, id: unknown, property: keyof Entity<T>)
	{
		return this.withContext(type, () => super.remove(type, id, property))
	}

	async search<T extends object>(type: Type<T>, search: SearchType<T> = {}, options?: Options): Promise<Entity<T>[]>
	{
		return this.withContext(type, () => super.search(type, search, options))
	}

	async update<T extends object>(object: Entity<T>)
	{
		return this.withContext(object, () => super.update(object))
	}

	private async withContext<T>(context: Context, operation: () => Promise<T>)
	{
		return (this.connection ?? await this.connect()).run(context, operation)
	}

}
