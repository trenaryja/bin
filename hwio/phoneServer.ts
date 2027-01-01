import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
// Built by build.ts from server/ (`bun run build`); embedded in the compiled binary.
import serverJar from '../target/android/hwio-server.jar' with { type: 'file' }
import { adb$, sweepJars } from './adb'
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
const pushServer = async (serial: string, id: string, owned: readonly string[]) => {
	const local = join(tmpdir(), 'hwio-server.jar')
	await Bun.write(local, Bun.file(serverJar))
	const [server, scrcpy] = deviceJars(id)
	// The sweep is told `id`: its jars arrive while it looks, in no server's hold yet.
	await Promise.all([
		sweepJars(serial, [...owned, id]),
		adb$`adb -s ${serial} push ${local} ${server}`.quiet(),
		adb$`adb -s ${serial} push ${scrcpyJar()} ${scrcpy}`.quiet(),
	])
}

/** Whether both of run `id`'s jars are on the phone: another run's sweep can remove them under a runner that pushed once. */
const jarsPresent = async (serial: string, id: string) =>
	(await adb$`adb -s ${serial} shell ls ${deviceJars(id)}`.nothrow().quiet()).exitCode === 0

/** Pushes run `id`'s jars unless this runner already did and both are still there; `pushed` remembers the phones. */
export const ensureServer = async (serial: string, id: string, owned: readonly string[], pushed: Set<string>) => {
	if (!pushed.has(serial) || !(await jarsPresent(serial, id))) await pushServer(serial, id, owned)
	pushed.add(serial)
}

export const removeServer = (serial: string, id: string) =>
	adb$`adb -s ${serial} shell rm -f ${deviceJars(id)}`.nothrow().quiet()

/** Refuses a phone where another server (another `hwio up`, this computer or another) already streams one that `clashes`: two servers evict each other's cameras in a loop (measured: both runs restart every few seconds and neither streams). `own` is this runner's id, whose dying predecessor may still be exiting. */
export const assertFree = async (serial: string, clashes: (stream: Stream) => boolean, own?: string) => {
	const ps = await adb$`adb -s ${serial} shell ps -A -o PID,STIME,ARGS`.nothrow().quiet()
	for (const line of ps.text().split('\n')) {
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

/** A server run that does one thing and ends: `command` starts it with its arguments, `end` takes its jars off the phone. */
export const ownRun = async (serial: string, runs: Set<string>) => {
	const id = runId()
	const end = async () => {
		runs.delete(id)
		await removeServer(serial, id)
	}
	runs.add(id)
	await pushServer(serial, id, [...runs]).catch(async (error: unknown) => {
		await end()
		throw error
	})
	return { command: (args: string[]) => serverCommand(serial, id, args), end }
}
