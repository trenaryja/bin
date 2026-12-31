import { $ } from 'bun'
import { expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

const Config = z.looseObject({ targets: z.array(z.looseObject({ lang: z.string(), output: z.string().optional() })) })

// A Linux server builds hwio from a checkout with no Rust: a new embed of a Rust program broke that unnoticed once.
// Skipped where the phone jar can't be built (CI's runner): hwio embeds it, as it would the Rust program.
test.skipIf(!Bun.which('javac') || !Bun.which('d8'))(
	'hwio builds from a fresh checkout without Rust',
	async () => {
		const fresh = mkdtempSync(join(tmpdir(), 'bin-build-'))
		try {
			const tracked = (await $`git ls-files`.cwd(import.meta.dir).text()).trim().split('\n')
			for (const file of tracked) cpSync(join(import.meta.dir, file), join(fresh, file), { recursive: true })
			symlinkSync(join(import.meta.dir, 'node_modules'), join(fresh, 'node_modules'))
			const config = Config.parse(await Bun.file(join(fresh, 'build.json')).json())
			const targets = config.targets.filter(({ lang, output }) => lang === 'android' || output === 'hwio')
			await Bun.write(join(fresh, 'build.json'), JSON.stringify({ ...config, targets }))
			await $`bun build.ts --compile --no-rust`.cwd(fresh).quiet()
			expect(await $`${join(fresh, '.bin/hwio')} --help`.text()).toContain('hwio up')
		} finally {
			rmSync(fresh, { recursive: true, force: true })
		}
	},
	120_000,
)
