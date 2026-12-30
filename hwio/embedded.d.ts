declare module '*.jar' {
	/** Where Bun serves the file: the real path from source, an embedded one in a compiled binary. */
	const path: string
	export default path
}

declare module '*/hwio-hear' {
	const path: string
	export default path
}
