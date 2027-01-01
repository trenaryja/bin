import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as R from 'remeda'
// Built by build.ts from server/ (`bun run build`); embedded in the compiled binary.
import serverJar from '../target/android/hwio-server.jar' with { type: 'file' }
import { adbRun, adbText, sweepJars } from './adb'
import { SERVER, type Stream } from './core'
import { toolPath } from './tools'

/** Each run's own copies on the phone, named by its id: one run's cleanup never deletes the jars another run restarts from. */
const deviceJars = (id: string) => [`/data/local/tmp/hwio-${id}.jar`, `/data/local/tmp/hwio-${id}-scrcpy.jar`] as const

/** A random 8-hex-digit id: names one run's jars and sockets on the phone. */
export const runId = () => crypto.getRandomValues(new Uint32Array(1))[0]?.toString(16).padStart(8, '0') ?? '0'

/** scrcpy's server jar, which `HwioServer` borrows its camera shims from: kept current by scrcpy's own releases. */
const scrcpyJar = () => {
	const home = dirname(realpathSync(toolPath('scrcpy')))
	// Its Windows release keeps the jar beside the program.
	const jars = [join(home, '../share/scrcpy/scrcpy-server'), join(home, 'scrcpy-server')]
	const jar = jars.find((path) => existsSync(path))
	if (!jar) throw new Error(`no scrcpy server jar at ${jars.join(' or ')}`)
	return jar
}

/** Copies both jars to the phone; adb can't read the copy embedded in the compiled binary, so that one goes via tmp. */
const pushServer = async (serial: string, id: string, owned: readonly string[], signal?: AbortSignal) => {
	const local = join(tmpdir(), 'hwio-server.jar')
	await Bun.write(local, Bun.file(serverJar))
	const [server, scrcpy] = deviceJars(id)
	// The sweep is told `id`: its jars arrive while it looks, in no server's hold yet.
	await Promise.all([
		sweepJars(serial, [...owned, id], signal),
		adbText(['adb', '-s', serial, 'push', local, server], signal),
		adbText(['adb', '-s', serial, 'push', scrcpyJar(), scrcpy], signal),
	])
}

/** Whether both of run `id`'s jars are on the phone: another run's sweep can remove them under a runner that pushed once. */
const jarsPresent = async (serial: string, id: string, signal?: AbortSignal) =>
	(await adbRun(['adb', '-s', serial, 'shell', 'ls', ...deviceJars(id)], signal)).code === 0

/** What ends a step of reaching a phone: `signal` the step itself, `cleanup` the removal of what it left there. */
export type Bounds = { signal?: AbortSignal; cleanup?: AbortSignal }

/** Takes run `id`'s jars off the phone, as far as it answers before `signal` aborts. */
export const removeServer = (serial: string, id: string, signal?: AbortSignal) =>
	adbRun(['adb', '-s', serial, 'shell', 'rm', '-f', ...deviceJars(id)], signal)
		.then(R.doNothing())
		.catch(R.doNothing())

/** Pushes run `id`'s jars unless this runner already did and both are still there; `pushed` remembers the phones. */
export const ensureServer = async (
	serial: string,
	id: string,
	{ owned, pushed, signal, cleanup }: { owned: readonly string[]; pushed: Set<string> } & Bounds,
) => {
	if (!pushed.has(serial) || !(await jarsPresent(serial, id, signal)))
		await pushServer(serial, id, owned, signal).catch(async (error: unknown) => {
			await removeServer(serial, id, cleanup)
			throw error
		})
	pushed.add(serial)
}

/** Refuses a phone where another server (another `hwio up`, this computer or another) already streams one that `clashes`: two servers evict each other's cameras in a loop (measured: both runs restart every few seconds and neither streams). `own` is this runner's id, whose dying predecessor may still be exiting. */
export const assertFree = async (
	serial: string,
	clashes: (stream: Stream) => boolean,
	{ own, signal }: { own?: string; signal?: AbortSignal },
) => {
	const ps = await adbRun(['adb', '-s', serial, 'shell', 'ps', '-A', '-o', 'PID,STIME,ARGS'], signal)
	for (const line of ps.stdout.split('\n')) {
		const match = /^\s*(\d+)\s+(\S+)\s+app_process \/ (\S+) (.*)$/.exec(line)
		if (match?.[3] !== SERVER.main) continue
		const running = SERVER.parseArgs(match[4] ?? '')
		const clash = running?.streams.filter(clashes)
		if (running && running.scid !== own && clash && clash.length > 0)
			throw new Error(
				`${clash.join(' + ')} already streaming from another \`hwio up\` (since ${match[2]}, this computer or another) — stop that one first; if it's gone, \`adb -s ${serial} shell kill ${match[1]}\``,
			)
	}
}

/** The code the phone's shell exits with once SIGABRT ended the server, 128 + 6, printing a bare "Aborted". */
export const ABORTED = 134

/** Whether `line` is that "Aborted", which names nothing: `abortCause` does. */
export const isBareAbort = (line: string) => line.trim() === 'Aborted'

/** What run `id`'s last report in a phone's crash log, as `logcat -v raw` prints it, says it aborted for. */
const abortMessage = (crashLog: string, id: string) => {
	// A stream's run has its id first; one that does one thing, after its verb.
	const ran = new RegExp(`${SERVER.main} (?:[a-z]+ )?${id} `)
	const report = crashLog.split(/^\*{3}(?: \*{3})+$/m).findLast((text) => ran.test(text))
	// Several lines where Java's runtime aborts: what was wrong, then the calls it came from.
	return /^Abort message: '([\s\S]*?)'\r?$/m.exec(report ?? '')?.[1]?.replaceAll(/\s+/g, ' ')
}

/** Why native code on the phone at `serial` ended run `id`'s server with SIGABRT, from the phone's crash log: no Java handler sees it. */
export const abortCause = async (serial: string, id: string, signal?: AbortSignal) => {
	const crashLog = ['adb', '-s', serial, 'logcat', '-b', 'crash', '-d']
	const printed = await adbText([...crashLog, '-v', 'raw'], signal).catch(() => '')
	const cause = abortMessage(printed, id)
	return `hwio's server on the phone aborted: ${cause ?? `its crash log doesn't say why (\`${crashLog.join(' ')}\`)`}`
}

export const serverCommand = (serial: string, id: string, args: string[]) => [
	'adb',
	'-s',
	serial,
	'shell',
	`CLASSPATH=${deviceJars(id).join(':')}`,
	...(process.env.HWIO_MAX_LOAD ? [`HWIO_MAX_LOAD=${process.env.HWIO_MAX_LOAD}`] : []),
	'app_process',
	'/',
	SERVER.main,
	...args,
]

/** A server run that does one thing and ends: `command` starts it with the arguments `args` gives for its id, `aborted` says why it did (`abortCause`), `end` takes its jars off the phone. */
export const ownRun = async (serial: string, runs: Set<string>, { signal, cleanup }: Bounds = {}) => {
	const id = runId()
	let ended: Promise<void> | undefined
	/** Once, however often asked. */
	const end = () => {
		runs.delete(id)
		return (ended ??= removeServer(serial, id, cleanup))
	}
	runs.add(id)
	await pushServer(serial, id, [...runs], signal).catch(async (error: unknown) => {
		await end()
		throw error
	})
	return {
		command: (args: (id: string) => string[]) => serverCommand(serial, id, args(id)),
		// Asked within the cleanup's time: a run told to stop may abort as it does.
		aborted: () => abortCause(serial, id, cleanup ?? signal),
		end,
	}
}
