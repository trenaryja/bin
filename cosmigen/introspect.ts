import type { core, ZodType } from 'zod'
import { z } from 'zod'
import type { FidelityLoss, FieldMeta, FormatCategory } from './types'

/**
 * Schemas reached through a definition are typed as core schemas, but anything
 * built with `z.*` is a classic one — which is what carries `.description`.
 */
const classic = (schema: core.$ZodType) => {
	if (schema instanceof z.ZodType) return schema
	throw new Error('cosmigen reads schemas built with `zod`, not `zod/mini`')
}

/** Unwrap Zod wrappers (optional, default, nullable, readonly, catch, pipe, lazy) to get the inner type */
function unwrap(schema: ZodType): { inner: ZodType; isOptional: boolean; defaultValue?: unknown } {
	let isOptional = false
	let defaultValue: unknown
	let current = schema

	for (;;)
		if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
			isOptional = true
			current = classic(current.def.innerType)
		} else if (current instanceof z.ZodDefault || current instanceof z.ZodPrefault) {
			// Zod resolves a `.default(() => value)` getter when the definition is read.
			defaultValue = current.def.defaultValue
			current = classic(current.def.innerType)
		} else if (current instanceof z.ZodCatch || current instanceof z.ZodNonOptional || current instanceof z.ZodReadonly)
			current = classic(current.def.innerType)
		// `.transform()` wraps the source schema in a pipe; the input side is what a config file actually has to contain.
		else if (current instanceof z.ZodPipe) current = classic(current.def.in)
		else if (current instanceof z.ZodLazy) current = classic(current.def.getter())
		else return { inner: current, isOptional, defaultValue }
}

/** `z.string().regex()` records a `string_format` check tagged `regex`. */
const hasRegexCheck = (schema: ZodType) =>
	schema instanceof z.ZodString && (schema.def.checks ?? []).some((check) => check instanceof z.core.$ZodCheckRegex)

function shapeToFields(shape: Record<string, core.$ZodType>): FieldMeta[] {
	return Object.entries(shape).map(([key, value]) => introspectField(key, classic(value)))
}

const COMPLEX_TYPES = new Set(['date', 'function', 'map', 'set', 'symbol'])

/** Extract metadata from a single Zod field */
export function introspectField(name: string, schema: ZodType): FieldMeta {
	const { inner, isOptional, defaultValue } = unwrap(schema)
	const typeName = inner.def.type

	const meta: FieldMeta = {
		name,
		typeName,
		description: schema.description ?? inner.description,
		defaultValue,
		isOptional: isOptional || defaultValue !== undefined,
		isFunction: typeName === 'function',
		isDate: typeName === 'date',
		isRegex: hasRegexCheck(inner),
		isSymbol: typeName === 'symbol',
		isMap: typeName === 'map',
		isSet: typeName === 'set',
	}

	if (inner instanceof z.ZodArray) meta.elementType = unwrap(classic(inner.def.element)).inner.type
	if (inner instanceof z.ZodObject) meta.children = shapeToFields(inner.def.shape)
	if (inner instanceof z.ZodEnum) meta.enumValues = inner.options.filter((value) => typeof value === 'string')
	if (inner instanceof z.ZodLiteral) meta.literalValue = inner.def.values[0]

	return meta
}

/** Introspect a root Zod object schema to extract all field metadata */
export function introspectSchema(schema: ZodType): FieldMeta[] {
	const { inner } = unwrap(schema)
	if (!(inner instanceof z.ZodObject)) throw new TypeError(`Root schema must be a z.object(). Got: ${inner.def.type}`)
	return shapeToFields(inner.def.shape)
}

/** Determine fidelity losses for a set of fields in a given format category */
export function analyzeFidelity(fields: FieldMeta[], category: FormatCategory, prefix = ''): FidelityLoss[] {
	const losses: FidelityLoss[] = []

	for (const field of fields) {
		const path = prefix ? `${prefix}.${field.name}` : field.name

		if (category === 'json' || category === 'yaml') {
			if (field.isFunction)
				losses.push({ field: path, reason: `Functions cannot be represented in ${category.toUpperCase()}` })

			if (field.isSymbol)
				losses.push({ field: path, reason: `Symbols cannot be represented in ${category.toUpperCase()}` })

			if (field.isMap)
				losses.push({ field: path, reason: `Map objects cannot be represented in ${category.toUpperCase()}` })

			if (field.isSet)
				losses.push({ field: path, reason: `Set objects cannot be represented in ${category.toUpperCase()}` })

			if (field.isRegex)
				losses.push({ field: path, reason: `RegExp patterns are stored as plain strings in ${category.toUpperCase()}` })
		}

		if (category === 'json' && field.isDate)
			losses.push({ field: path, reason: 'Date objects are serialized as ISO strings in JSON (not revived on parse)' })

		if (field.children) losses.push(...analyzeFidelity(field.children, category, path))
	}

	return losses
}

/** Generate a placeholder/example value for a field */
export function exampleValue(field: FieldMeta): unknown {
	if (field.defaultValue !== undefined) return field.defaultValue
	if (field.literalValue !== undefined) return field.literalValue
	if (field.enumValues?.length) return field.enumValues[0]

	switch (field.typeName) {
		case 'string':
			return ''
		case 'number':
		case 'bigint':
			return 0
		case 'boolean':
			return false
		case 'array':
			return []
		case 'object':
			return field.children ? Object.fromEntries(field.children.map((c) => [c.name, exampleValue(c)])) : {}
		case 'null':
			return null
		case 'date':
			return new Date().toISOString()
		case 'function':
			return undefined // handled specially in JS/TS generators
		case 'record':
			return {}
		default:
			return null
	}
}

/** Check if any field in the tree uses complex types */
export function hasComplexTypes(fields: FieldMeta[]): boolean {
	return fields.some((f) => COMPLEX_TYPES.has(f.typeName) || (f.children && hasComplexTypes(f.children)))
}
