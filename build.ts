#!/usr/bin/env bun
// Build all scripts to .bin/
// Add or remove targets in build.json — no changes needed here for new scripts.
//
// Flags (skip the prompt):
//   --symlink   Symlink TS scripts (requires bun on PATH at runtime)
//   --compile   Compile TS scripts to self-contained binaries
import { cancel, intro, isCancel, log, outro, select } from '@clack/prompts'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { join, relative } from 'node:path'
import { z } from 'zod'
import buildConfig from './build.json'
import pkg from './package.json'

const TsTarget = z.object({ lang: z.literal('typescript'), entry: z.string(), output: z.string() })
const RustTarget = z.object({ lang: z.literal('rust'), crate: z.string().optional() })
const ShellTarget = z.object({ lang: z.literal('shell'), entry: z.string(), output: z.string() })
const BuildConfig = z.object({
	targets: z.array(z.discriminatedUnion('lang', [TsTarget, RustTarget, ShellTarget])),
})

const ROOT = import.meta.dir
const BIN_DIR = join(ROOT, '.bin')
const parsed = BuildConfig.safeParse(buildConfig)
if (!parsed.success) throw new Error(`build.json: ${z.prettifyError(parsed.error)}`)
const { targets } = parsed.data

mkdirSync(BIN_DIR, { recursive: true })

const cleanBunTemp = () => {
	for (const file of readdirSync(ROOT)) if (file.endsWith('.bun-build')) rmSync(join(ROOT, file))
}

type TsMode = 'compile' | 'symlink'

async function resolveMode(): Promise<TsMode> {
	if (process.argv.includes('--symlink')) return 'symlink'
	// Without a TTY (CI, agents, `bun run build < /dev/null`) nobody can answer the
	// prompt and the build hangs forever. Compile is the safe default: self-contained.
	if (process.argv.includes('--compile') || !process.stdin.isTTY) return 'compile'

	const answer = await select({
		message: 'TypeScript build mode?',
		options: [
			{ value: 'symlink', label: 'Symlink', hint: 'requires bun on PATH · edits reflect immediately' },
			{ value: 'compile', label: 'Compile to binary', hint: 'self-contained · no bun required at runtime' },
		],
	})

	if (isCancel(answer)) {
		cancel('Cancelled.')
		process.exit(0)
	}

	return answer
}

cleanBunTemp()
intro(`${pkg.name} build`)
const tsMode = await resolveMode()
// Before TypeScript: `--compile` embeds the engine libraries cargo builds.
await buildRust()

const tsTargets = targets.filter((target) => target.lang === 'typescript')

if (tsMode === 'symlink') {
	log.step('Symlinking TypeScript scripts...')

	for (const { entry, output } of tsTargets) {
		const source = join(ROOT, entry)
		const target = join(BIN_DIR, output)
		chmodSync(source, 0o755) // kernel requires +x on the target to honor the shebang

		try {
			unlinkSync(target)
		} catch {
			/* not yet linked — fine */
		}

		symlinkSync(relative(BIN_DIR, source), target) // relative so .bin/ stays portable
		log.success(`${output} → ${relative(ROOT, source)}`)
	}
} else {
	log.step('Building TypeScript scripts...')

	for (const { entry, output } of tsTargets) {
		const result = spawnSync(
			'bun',
			['build', '--compile', '--minify', '--outfile', join(BIN_DIR, output), join(ROOT, entry)],
			{ stdio: ['ignore', 'pipe', 'pipe'] },
		)

		if (result.status === 0) log.success(output)
		else {
			log.error(output)
			console.error(result.stderr.toString())
		}
	}
}

const shellTargets = targets.filter((target) => target.lang === 'shell')

if (shellTargets.length > 0) {
	log.step('Symlinking shell scripts...')

	for (const { entry, output } of shellTargets) {
		const source = join(ROOT, entry)
		const target = join(BIN_DIR, output)
		chmodSync(source, 0o755)

		try {
			unlinkSync(target)
		} catch {
			/* not yet linked — fine */
		}

		symlinkSync(relative(BIN_DIR, source), target)
		log.success(`${output} → ${relative(ROOT, source)}`)
	}
}

async function buildRust(): Promise<void> {
	if (!Bun.which('cargo')) {
		log.warn('Skipping Rust (cargo not found).')
		return
	}

	log.step('Building Rust binaries...')
	const rustTarget = targets.find((target) => target.lang === 'rust')
	const crate = rustTarget?.crate ?? '.'

	const proc = Bun.spawn(['cargo', 'build', '--release', '--workspace'], {
		cwd: join(ROOT, crate),
		stdout: 'ignore',
		stderr: 'pipe',
	})

	// Drain stderr concurrently so a full buffer never blocks cargo
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])

	if (exitCode === 0) {
		const releaseDir = join(ROOT, crate, 'target', 'release')
		const skip = new Set(['build', 'deps', 'examples', 'incremental'])

		for (const bin of readdirSync(releaseDir)) {
			if (bin.includes('.') || skip.has(bin)) continue
			copyFileSync(join(releaseDir, bin), join(BIN_DIR, bin))
			log.success(bin)
		}
	} else {
		log.error('Rust build failed')
		console.error(stderr)
	}
}

cleanBunTemp()
outro('Done. Binaries in .bin/')
