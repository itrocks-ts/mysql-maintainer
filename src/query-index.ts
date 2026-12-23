import { jsonQueryIndex } from './json'

type ExplainRow = {
	filtered: number | string | null
	rows:     number | string | null
	table:    string
	type:     string
}

const endPredicate = new Set(['GROUP', 'HAVING', 'LIMIT', 'ORDER'])
const identifier   = /^(?:\x60(?:\x60\x60|[^\x60])+\x60|[a-z_][a-z_0-9]*)$/i
const sqlToken     = new RegExp(
	[
		/\/\*[\s\S]*?\*\/|--(?=\s)[^\r\n]*|#[^\r\n]*/.source,
		/\x60(?:\x60\x60|[^\x60])*\x60|'(?:\\[\s\S]|''|[^'\\])*'|"(?:\\[\s\S]|""|[^"\\])*"/.source,
		/[a-z_][a-z_0-9]*|[0-9]+|\S/.source
	].join('|'),
	'gi'
)

function identifierOf(token?: string)
{
	if (!token || !identifier.test(token)) return undefined
	return token.startsWith('\x60')
		? token.slice(1, -1).replaceAll('\x60\x60', '\x60')
		: token
}

function likeEscape(token: string | undefined, value: unknown)
{
	if (token === '?') {
		return (typeof value === 'string') ? value : ''
	}
	const quote = token?.[0]
	if (token && ((quote === "'") || (quote === '"'))) {
		return token.slice(1, -1).replaceAll(quote + quote, quote).replace(/\\(.)/g, '$1')
	}
	return ''
}

export function likeVariants(tokens: string[], values: readonly unknown[], backslashEscapes: boolean)
{
	let   parameter          = 0
	const variants: string[] = []

	for (let index = 0; index < tokens.length; index ++) {
		if (tokens[index] !== '?') continue
		const position = parameter ++
		if (tokens[index - 1]?.toUpperCase() !== 'LIKE') continue

		const pattern = values[position]
		if (typeof pattern !== 'string') continue

		const escape =
			(tokens[index + 1]?.toUpperCase() === 'ESCAPE') ? likeEscape(tokens[index + 2], values[parameter]) :
			backslashEscapes                                ? '\\' :
			''
		const wildcard = ((pattern[0] === '%') || (pattern[0] === '_')) && (pattern[0] !== escape)
		variants.push(`${position}:${wildcard ? 'wildcard' : 'prefix'}`)
	}

	return variants
}

export function queryIndex(tokens: string[], plan: ExplainRow[], variants: string[])
{
	const [scan] = plan
	if ((plan.length !== 1) || (scan.type !== 'ALL') || (Number(scan.rows) < 1_000)) return
	if ((scan.filtered === null) || (Number(scan.filtered) > 10)) return
	if (tokens[0]?.toUpperCase() !== 'SELECT') return

	const words = tokens.map(token => token.toUpperCase())
	const from  = words.indexOf('FROM')
	const where = words.indexOf('WHERE')
	if ((from < 0) || (where < from)) return

	const table  = identifierOf(tokens[from + 1])
	const source = tokens.slice(from + 2, where)
	if (!table || (source.length > 2) || ((source.length === 2) && (source[0].toUpperCase() !== 'AS'))) return
	const alias = source.length
		? identifierOf(source.at(-1))
		: table
	if (alias !== scan.table) return

	const end       = words.findIndex((word, index) => (index > where) && endPredicate.has(word))
	const predicate = tokens.slice(where + 1, (end < 0) ? undefined : end)
	const json      = jsonQueryIndex(predicate, alias!)
	if (json) {
		const position = tokens.slice(0, where + 1).filter(token => token === '?').length
		if ((json.operator === 'LIKE') && !variants.includes(position + ':prefix')) return
		return { column: json.column, key: json.key, table }
	}
	const qualified = (predicate[1] === '.')
	const column    = identifierOf(predicate[qualified ? 2 : 0])
	const operator  = predicate[qualified ? 3 : 1]?.toUpperCase()
	const parameter = qualified ? 4 : 2
	if (!column || (qualified && (identifierOf(predicate[0]) !== alias)) || (predicate[parameter] !== '?')) return

	const tail = predicate.slice(parameter + 1)
	if (operator === 'LIKE') {
		const position = tokens.slice(0, where + 1).filter(token => token === '?').length
		if (!variants.includes(`${position}:prefix`)) return
		if (tail.length && ((tail.length !== 2) || (tail[0].toUpperCase() !== 'ESCAPE'))) return
	}
	else if ((operator !== '=') || tail.length) {
		return
	}
	if (![table, column].every(name => /^[a-z_0-9]+$/i.test(name))) return

	return { column, table }
}

export function queryTokens(sql: string): string[]
{
	return sql.match(sqlToken) ?? []
}
