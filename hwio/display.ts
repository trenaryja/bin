/** A screen's `<stream> display off|on` line (`server/Screen.java`; off covers doze, frames keep flowing black) -> which; anything else -> undefined. */
export const displayOf = (line: string) => {
	const [, stream, power] = /^([a-z][a-z0-9-]*) display (on|off)$/.exec(line) ?? []
	return stream ? { stream, off: power === 'off' } : undefined
}
