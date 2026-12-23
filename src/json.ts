import type { Type }          from '@itrocks/class-type'
import { typeOf }             from '@itrocks/class-type'
import { CollectionType }     from '@itrocks/property-type'
import { ReflectClass }       from '@itrocks/reflect'
import { IndexKey }           from '@itrocks/schema'
import { jsonExpression }     from '@itrocks/schema-to-mysql'
import { JSON as JSON_STORE } from '@itrocks/store'
import { storeFormatOf }      from '@itrocks/store'
import { storeOf }            from '@itrocks/store'
import type { Context }       from './contextual-connection'

export function contextualJsonKey(context: Context, table: string, key: IndexKey): boolean
{
	if (!key.json) return true
	const contexts = Array.isArray(context)
		? context
		: [context]
	const owner = contexts.map(typeOf).find(type => storeOf(type) === table)
	if (!owner) return false
	const root = new ReflectClass(owner).properties.find(property => {
		const name = storeOf(owner, property.name)
		return (storeFormatOf(owner, property.name) === JSON_STORE)
			&& (name === key.columnName)
	})
	if (!root) return false
	let propertyType = root.type
	for (const segment of key.json.path) {
		if (segment === '*') {
			if (!(propertyType instanceof CollectionType)) return false
			propertyType = propertyType.elementType
			continue
		}
		if (typeof propertyType.lead !== 'function') return false
		const type     = propertyType.lead as Type<any>
		const property = new ReflectClass(type).properties.find(candidate => {
			const storage = storeOf(type, candidate.name)
			return (storage !== false) && ((((typeof storage === 'string') && storage) || String(candidate.name)) === segment)
		})
		if (!property) return false
		propertyType = property.type
	}
	const type   = propertyType.lead
	const scalar =
		(type === String)                         ? 'string'   :
		(type === Date)                           ? 'datetime' :
		(type === Number)                         ? 'decimal'  :
		((type === Boolean) || (type === BigInt)) ? 'integer'  :
		undefined
	if (!scalar || (!key.json.array && (key.json.type !== scalar))) return false
	key.json.type  = scalar
	const quote    = String.fromCharCode(96)
	key.expression = jsonExpression(quote + key.columnName + quote, key.json.path, scalar, key.json.array)
	return true
}

export function jsonQueryIndex(tokens: string[], alias: string)
{
	let   position   = 0
	const take       = (...words: string[]) => words.every(word => tokens[position ++]?.toUpperCase() === word)
	const identifier = (token?: string) =>
	{
		if (!token) return
		const quote = String.fromCharCode(96)
		return token.startsWith(quote)
			? token.slice(1, -1).replaceAll(quote + quote, quote)
			: token
	}
	const array  = tokens[0] === '?'
	let   nullIf = false
	if (array) {
		if (!take('?', 'MEMBER', 'OF', '(')) return
	}
	else {
		if (!take('CAST', '(', 'JSON_UNQUOTE', '(')) return
		nullIf = tokens[position]?.toUpperCase() === 'NULLIF'
		if (nullIf && !take('NULLIF', '(')) return
	}
	if (!take('JSON_EXTRACT', '(')) return
	if (identifier(tokens[position ++]) !== alias) return
	if (!take('.')) return
	const column = identifier(tokens[position ++])
	if (!column || !/^[a-z_0-9]+$/i.test(column) || !take(',')) return
	const literal = tokens[position ++]
	if (!literal?.startsWith("'") || !literal.endsWith("'")) return
	const path     = literal.slice(1, -1).replaceAll("''", "'")
	const segments = path.slice(1).match(/\[\*\]|\."(?:\\.|[^"\\])*"/g)
	if (!segments || (('$' + segments.join('')) !== path)) return
	const names: string[] = segments.map(segment => (segment === '[*]')
		? '*'
		: JSON.parse(segment.slice(1)))
	if (array) {
		if (!take(')', ')') || (position !== tokens.length)) return
		const key = new IndexKey(column)
		key.json  = { path: names, type: 'string', array: true }
		return { column, key, operator: 'MEMBER OF' }
	}
	if (!take(')')) return
	if (nullIf && !take(',', 'CAST', '(', "'NULL'", 'AS', 'JSON', ')', ')')) return
	if (!take(')', 'AS')) return
	const cast = tokens[position ++]?.toUpperCase()
	let type: string
	if (cast === 'CHAR') {
		if (!take('(', '255', ')')) return
		type = 'string'
	}
	else if (cast === 'DECIMAL') {
		if (!take('(', '65', ',', '20', ')')) return
		type = 'decimal'
	}
	else if (['DATE', 'DATETIME', 'SIGNED'].includes(cast)) {
		type = (cast === 'SIGNED')
			? 'integer'
			: cast.toLowerCase()
	}
	else {
		return
	}
	if (!take(')')) return
	const operator = tokens[position ++]?.toUpperCase()
	if (!['=', 'LIKE'].includes(operator) || !take('?') || (position !== tokens.length)) return
	const key      = new IndexKey(column)
	key.json       = { path: names, type, array: false }
	const quote    = String.fromCharCode(96)
	key.expression = jsonExpression(quote + column + quote, names, type)
	return { column, key, operator }
}
