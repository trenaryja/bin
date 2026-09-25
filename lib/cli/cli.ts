/**
 * Wraps a CLI main() function with standard error handling:
 * - Inquirer's ExitPromptError (Ctrl+C) exits cleanly with code 0
 * - A plain Error prints its message, anything else prints in full; both exit with code 1
 */
export const runCLI = (main: () => Promise<void>): void => {
	main().catch((err) => {
		if (err?.name === 'ExitPromptError') {
			console.log('\nCancelled.\n')
			process.exit(0)
		}

		console.error(err?.constructor === Error ? err.message : err)
		process.exit(1)
	})
}
