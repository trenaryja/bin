#!/usr/bin/env bun
// Build all scripts to .bin/
// Add or remove targets in build.json — no changes needed here for new scripts.
//
// Flags (skip the prompt):
//   --symlink   Symlink TS scripts (requires bun on PATH at runtime)
//   --compile   Compile TS scripts to self-contained binaries
//   --no-rust   Build as where cargo isn't installed
import { cancel, intro, isCancel, log, outro, select } from '@clack/prompts'
import { spawnSync } from 'node:child_process'
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { z } from 'zod'
import buildConfig from './build.json'
import pkg from './package.json'

const TsTarget = z.object({ lang: z.literal('typescript'), entry: z.string(), output: z.string() })
const RustTarget = z.object({ lang: z.literal('rust'), crate: z.string().optional() })
const ShellTarget = z.object({ lang: z.literal('shell'), entry: z.string(), output: z.string() })
const AndroidTarget = z.object({ lang: z.literal('android'), entry: z.string(), output: z.string() })
const BuildConfig = z.object({
	targets: z.array(z.discriminatedUnion('lang', [TsTarget, RustTarget, ShellTarget, AndroidTarget])),
})

const ROOT = import.meta.dir
const BIN_DIR = join(ROOT, '.bin')
const parsed = BuildConfig.safeParse(buildConfig)
if (!parsed.success) throw new Error(`build.json: ${z.prettifyError(parsed.error)}`)
const { targets } = parsed.data

if (process.env.GITHUB_ACTIONS) process.exit(0) // photo and hwio build only on a Mac
mkdirSync(BIN_DIR, { recursive: true })

/** Targets whose build failed; the closing line and exit code derive from it. */
const failures: string[] = []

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
// Before TypeScript: `--compile` embeds the engine libraries cargo builds and the jars d8 dexes.
await buildRust()
buildAndroid()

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
		// Bytecode skips parsing at startup. It defaults to CommonJS, which rejects the top-level await entries use.
		const flags = ['--compile', '--minify', '--bytecode', '--format=esm']
		const result = spawnSync('bun', ['build', ...flags, '--outfile', join(BIN_DIR, output), join(ROOT, entry)], {
			cwd: ROOT,
			stdio: ['ignore', 'pipe', 'pipe'],
		})

		if (result.status === 0) log.success(output)
		else {
			log.error(output)
			console.error(result.stderr.toString())
			failures.push(output)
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

/** The Android SDK: $ANDROID_HOME, else the one `d8` on PATH belongs to (`<sdk>/cmdline-tools/latest/bin/d8`). */
function androidSdk() {
	if (process.env.ANDROID_HOME) return process.env.ANDROID_HOME
	const d8 = Bun.which('d8')
	return d8 && join(dirname(realpathSync(d8)), '../../..')
}

/** Java sources -> one dex jar that `app_process` runs on a phone, compiled against the newest installed platform. */
function buildAndroid(): void {
	const androidTargets = targets.filter((target) => target.lang === 'android')
	if (androidTargets.length === 0) return
	const sdk = androidSdk()
	const platform = sdk && existsSync(join(sdk, 'platforms')) && readdirSync(join(sdk, 'platforms')).toSorted().at(-1)
	if (!sdk || !platform || !Bun.which('javac') || !Bun.which('d8')) {
		log.warn('Skipping Android (needs javac, d8 and an SDK platform: brew install openjdk android-commandlinetools).')
		return
	}
	log.step('Building Android jars...')
	const androidJar = join(sdk, 'platforms', platform, 'android.jar')

	for (const { entry, output } of androidTargets) {
		const work = mkdtempSync(join(tmpdir(), 'android-build-'))
		const sources = readdirSync(join(ROOT, entry), { recursive: true, encoding: 'utf8' })
			.filter((file) => file.endsWith('.java'))
			.map((file) => join(ROOT, entry, file))
		const run = (command: string[], cwd = ROOT) =>
			spawnSync(command[0] ?? '', command.slice(1), { cwd, encoding: 'utf8' })
		const steps = [
			() =>
				run([
					'javac',
					'--release',
					'11',
					'-Xlint:-options',
					'-cp',
					androidJar,
					'-d',
					join(work, 'classes'),
					...sources,
				]),
			() => {
				const classes = readdirSync(join(work, 'classes'), { recursive: true, encoding: 'utf8' })
					.filter((file) => file.endsWith('.class'))
					.map((file) => join(work, 'classes', file))
				// API 30: getConcurrentCameraIds, the oldest Android the camera servers need.
				return run(['d8', '--release', '--min-api', '30', '--lib', androidJar, '--output', work, ...classes])
			},
			() => run(['zip', '-q', join(work, 'out.jar'), 'classes.dex'], work),
		]
		const failed = steps.some((step) => {
			const result = step()
			if (result.status !== 0) console.error(result.stderr || result.stdout)
			return result.status !== 0
		})
		if (failed) {
			log.error(output)
			failures.push(output)
		} else {
			mkdirSync(dirname(join(ROOT, output)), { recursive: true })
			copyFileSync(join(work, 'out.jar'), join(ROOT, output))
			log.success(output)
		}
		rmSync(work, { recursive: true, force: true })
	}
}

async function buildRust(): Promise<void> {
	if (process.argv.includes('--no-rust') || !Bun.which('cargo')) {
		log.warn('Skipping Rust (--no-rust, or cargo not found): what needs a Rust program says so when run.')
		// A TypeScript target embeds a Rust program by its path: an empty file there lets the rest build without cargo.
		const { bin } = z
			.object({ bin: z.array(z.object({ name: z.string() })).default([]) })
			.parse(Bun.TOML.parse(readFileSync(join(ROOT, 'Cargo.toml'), 'utf8')))
		mkdirSync(join(ROOT, 'target/release'), { recursive: true })
		for (const { name } of bin)
			if (!existsSync(join(ROOT, 'target/release', name))) writeFileSync(join(ROOT, 'target/release', name), '')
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
		failures.push('rust')
		console.error(stderr)
	}
}

cleanBunTemp()
if (failures.length > 0) {
	process.exitCode = 1
	outro(`Failed: ${failures.join(', ')}`)
} else outro('Done. Binaries in .bin/')
