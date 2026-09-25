declare module '*.dylib' {
	/** Where Bun serves the file: the real path from source, an embedded one in a compiled binary. */
	const path: string
	export default path
}
