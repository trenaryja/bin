import { select } from '@clack/prompts'
import { $ } from 'bun'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import buildConfig from '../../build.json'

const ROOT = join(import.meta.dir, '../..')
const VERBS = ['serve', 'install', 'status', 'logs', 'start', 'stop', 'restart'] as const

type Verb = (typeof VERBS)[number]

const agent = (name: string) => {
	const label = `app.trenary.${name}`
	return {
		label,
		target: `gui/${process.getuid?.()}/${label}`,
		plist: join(homedir(), 'Library/LaunchAgents', `${label}.plist`),
		log: join(homedir(), 'Library/Logs', `${label}.log`),
	}
}

const isLoaded = async (name: string) =>
	(await $`launchctl print ${agent(name).target}`.nothrow().quiet()).exitCode === 0

const plistFor = (name: string, program: string) => {
	const { label, log } = agent(name)
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${label}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${program}</string>
		<string>serve</string>
	</array>
	<key>EnvironmentVariables</key>
	<dict>
		<key>PATH</key>
		<string>${process.env.PATH}</string>
	</dict>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>StandardOutPath</key>
	<string>${log}</string>
	<key>StandardErrorPath</key>
	<string>${log}</string>
</dict>
</plist>
`
}

const bootstrap = async (name: string) => {
	const { target, plist } = agent(name)
	await $`launchctl bootout ${target}`.nothrow().quiet()
	// bootout returns before the job is gone; bootstrapping into that gap fails with EIO.
	for (let attempt = 0; attempt < 10 && (await isLoaded(name)); attempt++) await Bun.sleep(500)
	await $`launchctl bootstrap gui/${process.getuid?.()} ${plist}`.quiet()
}

/** Runs `<program> serve` under launchd with the installing shell's PATH — launchd's own has no Homebrew. */
const installService = async (name: string, program: string) => {
	const { plist } = agent(name)
	const desired = plistFor(name, program)
	mkdirSync(join(homedir(), 'Library/LaunchAgents'), { recursive: true })
	mkdirSync(join(homedir(), 'Library/Logs'), { recursive: true })
	const current = existsSync(plist) ? await Bun.file(plist).text() : ''

	if (current === desired && (await isLoaded(name))) await $`launchctl kickstart -k ${agent(name).target}`.quiet()
	else {
		await Bun.write(plist, desired)
		await bootstrap(name)
	}
}

/**
 * - Symlinked targets see their real entry path, not the .bin/ name, so look it up in build.json.
 * - Compiled targets have no entry path on disk, so they're named after the binary.
 */
const resolveService = (entryPath: string) => {
	const output = buildConfig.targets.find(
		(target) => 'entry' in target && typeof target.entry === 'string' && join(ROOT, target.entry) === entryPath,
	)?.output
	return output
		? { name: output, program: join(ROOT, '.bin', output) }
		: { name: basename(process.execPath), program: process.execPath }
}

const pickVerb = async (name: string): Promise<Verb> => {
	const argument = process.argv[2]
	const verb = VERBS.find((x) => x === argument)
	if (verb) return verb
	if (argument || !process.stdin.isTTY) {
		console.error(`usage: ${name} ${VERBS.join('|')}`)
		process.exit(1)
	}

	const answer = await select({ message: name, options: VERBS.map((x) => ({ value: x, label: x })) })
	if (typeof answer !== 'string') process.exit(0)
	return answer
}

/** `serve` runs in the foreground (what launchd calls); `install` points the LaunchAgent at this checkout; the rest manage it. Pass `import.meta.path`. */
export const runService = async (entryPath: string, serve: () => unknown) => {
	const { name, program } = resolveService(entryPath)
	const { target, plist, log } = agent(name)
	const verb = await pickVerb(name)

	if (verb === 'serve') return serve()
	if (verb === 'install') {
		await installService(name, program)
		console.log(`${name} running from ${program} · logs at ${log}`)
		return
	}
	if (!existsSync(plist)) {
		console.error(`${name} has no LaunchAgent yet — run \`${name} install\``)
		process.exit(1)
	}

	switch (verb) {
		case 'status': {
			const printed = await $`launchctl print ${target}`.nothrow().quiet().text()
			const summary = printed.split('\n').filter((line) => /^\t(?:last exit code|pid|state) =/.test(line))
			console.log(summary.length ? summary.map((line) => line.trim()).join('\n') : 'not loaded')
			console.log(`log = ${log}`)
			return
		}
		case 'logs':
			return await $`tail -n 50 -f ${log}`.nothrow()
		case 'start':
			return await ((await isLoaded(name)) ? $`launchctl kickstart ${target}` : bootstrap(name))
		case 'stop':
			return await $`launchctl bootout ${target}`.nothrow()
		case 'restart':
			return await ((await isLoaded(name)) ? $`launchctl kickstart -k ${target}` : bootstrap(name))
	}
}
