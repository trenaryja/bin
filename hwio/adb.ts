import { $ } from 'bun'
import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import * as R from 'remeda'
import { SERVER } from './core'
import { pause } from './driver'

/**
 * Where hwio's adb commands go: its own adb server, so another tool's `adb kill-server` on the shared one (tcp:5037) no
 * longer drops every feed (seen: one from another agent session ended a whole wall mid-recording). Started with burst mode,
 * which Wi-Fi streams need for 60 fps. $HWIO_ADB_SERVER_SOCKET moves it (adb's ADB_SERVER_SOCKET form); `shared` uses adb's own.
 */
export const ADB_SOCKET = process.env.HWIO_ADB_SERVER_SOCKET ?? 'tcp:localhost:5039'
export const adbEnv =
	ADB_SOCKET === 'shared' ? process.env : { ...process.env, ADB_SERVER_SOCKET: ADB_SOCKET, ADB_BURST_MODE: '1' }
/** Bun's shell with `adbEnv`: every adb command, and the resolve command's `adb connect`, reach the same server. */
export const adb$ = new $.Shell()
adb$.env(adbEnv)

/** Where a phone's wireless debugging listens: Linux's default ephemeral range (net.ipv4.ip_local_port_range), a new port each boot. */
const DEBUG_PORTS = { first: 32_768, last: 60_999 } as const
/** Ports probed at once and how long each may take: a closed port refuses within a round trip, so a sweep is ~55 of them. */
const SWEEP = { width: 512, timeoutMs: 2000 } as const

type Answer = 'open' | 'refused' | 'silent'
const knock = (host: string, port: number) =>
	new Promise<Answer>((done) => {
		const socket = connect({ host, port, timeout: SWEEP.timeoutMs })
		const end = (answer: Answer) => {
			socket.destroy()
			done(answer)
		}
		socket.once('connect', () => end('open'))
		socket.once('timeout', () => end('silent'))
		socket.once('error', (error: NodeJS.ErrnoException) => end(error.code === 'ECONNREFUSED' ? 'refused' : 'silent'))
	})

const openPorts = async (host: string) => {
	// A phone that is up refuses a closed port, so silence from these few means it is off or away: a full sweep of timeouts would take ~2 min.
	const first = await Promise.all(Array.from({ length: 8 }, async (_, i) => knock(host, DEBUG_PORTS.first + i)))
	if (first.every((x) => x === 'silent'))
		throw new Error(`${host}: no answer — the phone is off, restarting or not on this network`)
	const open: number[] = []
	let next: number = DEBUG_PORTS.first
	const worker = async () => {
		while (next <= DEBUG_PORTS.last) {
			const port = next++
			if ((await knock(host, port)) === 'open') open.push(port)
		}
	}
	await Promise.all(Array.from({ length: SWEEP.width }, worker))
	return open
}

/** An IPv4 address or dotted hostname with no port: a phone whose wireless-debugging port hwio finds itself. */
export const isPhoneHost = (phone: string) => /^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(phone)

const adbStates = async () =>
	(await adb$`adb devices`.quiet().text())
		.split('\n')
		.slice(1)
		.map((line) => line.split('\t', 2))
		.map(([serial = '', state = '']) => ({ serial, state: state.trim() }))

/** How often a phone gone from adb's list is looked for while its stream waits to retry: one look is 10 ms on this computer and nothing on the phone (measured). */
const BACK_POLL_MS = 1000

/** Waits `ms`, or less: until `signal` aborts, or `serial` is in adb's list, which it says with true. A phone back 10 s after its link dropped streamed 12 s later, at its next retry; so, 3 s later (measured). */
export const backWithin = async (serial: string | undefined, ms: number, signal: AbortSignal) => {
	const end = Date.now() + ms
	const listed = async () => (await adbStates()).some((phone) => phone.serial === serial && phone.state === 'device')
	while (!(await listed())) {
		if (signal.aborted || Date.now() >= end) return false
		await pause(Math.min(BACK_POLL_MS, end - Date.now()), signal)
	}
	return true
}

/** Whether a listed phone still carries commands: one that lost power stays `device` in adb's list, and a feed on it hung (seen). */
const answers = async (serial: string) =>
	(await Bun.spawn(['adb', '-s', serial, 'shell', 'true'], {
		env: adbEnv,
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
		timeout: 5000,
	}).exited) === 0

/** The phone at `host` on whatever port its wireless debugging took this boot, connected; its old port's dead entry dropped first. */
const findPhone = async (host: string) => {
	const own = (await adbStates()).filter((x) => x.serial.startsWith(`${host}:`))
	for (const { serial, state } of own) {
		if (state === 'device' && (await answers(serial))) return serial
		await adb$`adb disconnect ${serial}`.nothrow().quiet()
	}
	const ports = await openPorts(host)
	for (const port of ports) {
		const serial = `${host}:${port}`
		await Bun.spawn(['adb', 'connect', serial], { env: adbEnv, stdout: 'ignore', stderr: 'ignore', timeout: 10_000 })
			.exited
		if ((await adbStates()).some((x) => x.serial === serial && x.state === 'device')) return serial
		await adb$`adb disconnect ${serial}`.nothrow().quiet()
	}
	throw new Error(
		ports.length === 0
			? `${host}: nothing listens on ports ${DEBUG_PORTS.first}-${DEBUG_PORTS.last} — turn on wireless debugging`
			: `${host}: no adb on its open ports (${ports.join(', ')}) — pair this machine once: \`adb pair\` with the code from Wireless debugging`,
	)
}

/** An adb serial or ip:port adb already knows passes through, a bare host is swept for its port; anything else goes to the resolve command. */
export const resolvePhone = async (phone: string, resolve: string) => {
	if ((await adbStates()).some((x) => x.serial === phone)) return phone
	if (isPhoneHost(phone)) return findPhone(phone)
	if (!existsSync(resolve))
		throw new Error(
			`${phone}: not in \`adb devices\`, and ${resolve ? `no resolve command at ${resolve}` : 'no resolve command is set to find it by name'} — give its address, or set "resolve" in the config`,
		)
	const found = await adb$`${resolve} ${phone}`.nothrow().quiet()
	if (found.exitCode !== 0)
		throw new Error(
			`${phone}: ${resolve} could not reach it (exit ${found.exitCode}) — wake its screen, or check wireless debugging`,
		)
	return found.text().trim()
}

/** Phone names the resolve command knows (`<resolve> --list`), for completion; none when it is missing or lists nothing. */
export const fleetNames = async (resolve: string) => {
	if (!existsSync(resolve)) return []
	const listed = await adb$`${resolve} --list`.nothrow().quiet()
	return listed.exitCode === 0 ? listed.text().split('\n').filter(Boolean) : []
}

const devices = (listing: string) =>
	listing
		.split('\n')
		.slice(1)
		.filter((line) => line.includes(' device '))
		.map((line) => ({ serial: line.split(/\s+/, 1)[0] ?? '', model: /model:(\S+)/.exec(line)?.[1] ?? '' }))

/** Phones on hwio's adb server; while it has none (no `hwio up` yet), the shared server's Wi-Fi phones, connected to it first. */
export const connectedPhones = async () => {
	if (!Bun.which('adb')) return []
	const own = devices(await adb$`adb devices -l`.quiet().text())
	if (own.length > 0 || ADB_SOCKET === 'shared') return own
	// Only a shared server already running: asking a stopped one would start it.
	if ((await $`nc -z localhost 5037`.nothrow().quiet()).exitCode !== 0) return own
	const shared = devices(
		await $`adb devices -l`
			.env({ ...process.env, ADB_SERVER_SOCKET: undefined })
			.quiet()
			.text(),
	)
	for (const { serial } of shared) if (serial.includes(':')) await adb$`adb connect ${serial}`.nothrow().quiet()
	return devices(await adb$`adb devices -l`.quiet().text())
}

/** Stops hwio's adb server once no other hwio process is left on it: its live connections cost phones battery (~4x drain, measured). */
export const releaseAdb = async () => {
	if (ADB_SOCKET === 'shared') return
	const others = (await $`pgrep -x hwio`.nothrow().quiet().text())
		.split('\n')
		.filter((pid) => pid && Number(pid) !== process.pid)
	if (others.length === 0) await adb$`adb kill-server`.nothrow().quiet()
}

/** Every phone by the name its feeds use: the fleet; only without one, whatever adb has connected (a fleet phone's serial would be a second name for it), one on Wi-Fi by its address alone, as its port changes each boot. */
export const phoneNames = async (resolve: string) => {
	const fleet = await fleetNames(resolve)
	if (fleet.length > 0) return fleet
	return R.unique((await connectedPhones()).map(({ serial }) => serial.replace(/^([^:][^.:]*\.[^:]+):\d+$/, '$1')))
}

/** The jars in a phone's `/data/local/tmp` listing that no running server (`running` ids) holds and no live run of this process (`owned` ids) is about to launch, left by a killed session (measured: 4 pairs on one phone after a night of restarts; a sibling runner's sweep removed a mid-restart runner's jars). */
export const staleJars = (files: readonly string[], running: readonly string[], owned: readonly string[]) =>
	files.filter((file) => {
		const id = /^hwio-([0-9a-f]{8})(?:-scrcpy)?\.jar$/.exec(file)?.[1]
		return id !== undefined && !running.includes(id) && !owned.includes(id)
	})

/** Removes the jars a killed session left behind, never one a running server (this computer's or another's) holds, nor one of `owned` (this process's runs, whose server may be down at this instant). */
export const sweepJars = async (serial: string, owned: readonly string[]) => {
	const [listing, ps] = await Promise.all([
		adb$`adb -s ${serial} shell ls /data/local/tmp`.nothrow().quiet(),
		adb$`adb -s ${serial} shell ps -A -o ARGS`.nothrow().quiet(),
	])
	if (listing.exitCode !== 0 || ps.exitCode !== 0) return
	const running = ps
		.text()
		.split('\n')
		.map((line) => {
			const args = /app_process \/ \S+ (.*)$/.exec(line)?.[1]
			return args ? SERVER.parseArgs(args)?.scid : undefined
		})
		.filter((scid) => scid !== undefined)
	const stale = staleJars(
		listing
			.text()
			.split('\n')
			.map((file) => file.trim()),
		running,
		owned,
	)
	if (stale.length === 0) return
	await adb$`adb -s ${serial} shell rm -f ${stale.map((file) => `/data/local/tmp/${file}`)}`.nothrow().quiet()
}
