#!/usr/bin/env bun
// compare-deps CLI — non-interactive, same output as the old shell script
import { runCLI } from '@/lib'
import type { Ecosystem } from './core'
import { detectEcosystem, fetchHealth, formatTable } from './core'

const ECOSYSTEM_FLAGS = new Map<string, Ecosystem>([
	['--npm', 'npm'],
	['--crate', 'crate'],
	['--go', 'go'],
])

async function main() {
	const args = process.argv.slice(2)
	let ecosystem: Ecosystem | null = null
	let json = false
	const packages: string[] = []

	for (const arg of args) {
		if (arg === '--help' || arg === '-h') {
			console.log('Usage: compare-deps [--npm|--crate|--go] [--json] <pkg1> <pkg2> [pkg3...]')
			return process.exit(0)
		}
		const flagged = ECOSYSTEM_FLAGS.get(arg)
		if (flagged) ecosystem = flagged
		else if (arg === '--json') json = true
		else if (arg.startsWith('-')) {
			console.error(`error: unknown flag: ${arg}`)
			process.exit(1)
		} else packages.push(arg)
	}

	if (packages.length < 2) {
		console.error('error: need at least 2 packages to compare')
		process.exit(1)
	}

	const results = await Promise.all(packages.map((pkg) => fetchHealth(pkg, ecosystem ?? detectEcosystem(pkg))))

	console.log(json ? JSON.stringify(results, null, 2) : formatTable(results))
}

runCLI(main)
