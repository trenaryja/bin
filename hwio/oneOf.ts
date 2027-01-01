/** The one of `choices` that `value` spells; else throws `bad <what> "<value>": <why>`, `why` naming the choices. */
export const oneOf = <T extends string>(
	what: string,
	value: string,
	choices: readonly T[],
	why = `expected ${choices.join(', ')}`,
) => {
	const known = choices.find((choice) => choice === value)
	if (known === undefined) throw new Error(`bad ${what} "${value}": ${why}`)
	return known
}
