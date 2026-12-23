#!/usr/bin/env bun
import { runCLI } from '@/lib'
import { diff, formatJobFields, loadJob, merge, upload } from './genfill'
import { grid } from './grid'

const USAGE = `Usage: photo genfill upload|merge|diff <job> [<file>] [--jobs <path>] [--out <dir>]
       photo grid <source> <out> [<factor>]

genfill round-trips a crop of a photo through an image generator and folds only what it changed back in.
  upload <job>         Write <job>-upload.jpg, the crop to send
  merge <job> <file>   Register, tone-match and blend the generator's <file> into the source:
                       <file>-merged.png plus keep-<file>.png, where the source was kept
  diff <job> <file>    Measure how far the generator moved and recolored the face:
                       <job>-compare.jpg panels and <job>-flicker.webp

Job file: { "<job>": { …fields, "extends"?: "<job>" } }, full-image pixel coordinates.
${formatJobFields()}

grid draws a labeled grid in full-resolution coordinates over a copy scaled by <factor> (default 0.25).

Options:
  --jobs <path>   Job file (default genfill.json)
  --out <dir>     Where outputs land (default .)
  -h, --help      Show this help`

const VALUED = new Set(['--jobs', '--out'])

const fail = (message: string) => {
	console.error(`error: ${message}\n\n${USAGE}`)
	process.exit(2)
}

const runGrid = ([source, out, factor]: readonly string[]) => {
	if (!source || !out) return fail('grid needs <source> and <out>')
	console.log(grid(source, out, factor === undefined ? undefined : Number(factor)))
}

const runGenfill = async ([verb, name, file]: readonly string[], jobs: string, directory: string) => {
	if (!name) return fail('genfill needs a <job>')
	if (verb === 'upload') {
		console.log(upload(await loadJob(jobs, name), directory))
		return
	}
	if (verb !== 'merge' && verb !== 'diff') return fail(`unknown genfill verb: ${verb}`)
	if (!file) return fail(`${verb} needs the generator's <file>`)
	console.log((verb === 'merge' ? merge : diff)(await loadJob(jobs, name), file, directory))
}

async function main() {
	const args = process.argv.slice(2)
	if (args.includes('-h') || args.includes('--help')) {
		console.log(USAGE)
		return
	}
	const unknown = args.filter((arg) => arg.startsWith('-') && !VALUED.has(arg))
	if (unknown.length) return fail(`unknown flag: ${unknown.join(' ')}`)

	const valueOf = (flag: string) => {
		const index = args.indexOf(flag)
		return index === -1 ? undefined : args[index + 1]
	}

	const [command, ...positional] = args.filter(
		(arg, index) => !arg.startsWith('-') && !VALUED.has(args[index - 1] ?? ''),
	)

	if (command === 'grid') {
		runGrid(positional)
		return
	}
	if (command === 'genfill') return runGenfill(positional, valueOf('--jobs') ?? 'genfill.json', valueOf('--out') ?? '.')
	fail(command ? `unknown command: ${command}` : 'no command')
}

runCLI(main)
