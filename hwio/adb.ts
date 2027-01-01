import { messageOf } from '@trenaryja/config'
import { $ } from 'bun'
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import * as R from 'remeda'
import { SERVER } from './core'
import { pause } from './driver'
import { CACHE_DIR } from './remembered'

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

/** `command` with `adbEnv`, run to its end; killed once `signal` aborts, which is then what it throws (Bun's shell takes no signal). */
export const adbRun = async (command: string[], signal?: AbortSignal) => {
	signal?.throwIfAborted()
	const child = Bun.spawn(command, { env: adbEnv, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
	const over = new AbortController()
	// Thrown without waiting on the pipes: a resolve command killed here can leave a child of its own holding them open.
	const killed = new Promise<never>((_, fail) => {
		const kill = () => {
			child.kill('SIGKILL')
			fail(signal?.reason)
		}
		// Taken off again at the end: a stream's signal outlives thousands of commands.
		signal?.addEventListener('abort', kill, { once: true, signal: over.signal })
	})
	const done = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	try {
		const [stdout, stderr, code] = await Promise.race([done, killed])
		return { stdout, stderr, code }
	} finally {
		over.abort()
	}
}

/** `adbRun`'s output; a command that fails throws what it printed. */
export const adbText = async (command: string[], signal?: AbortSignal) => {
	const { stdout, stderr, code } = await adbRun(command, signal)
	if (code !== 0) throw new Error(stderr.trim() || `exit ${code}`)
	return stdout
}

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

const openPorts = async (host: string, signal?: AbortSignal) => {
	// A phone that is up refuses a closed port, so silence from these few means it is off or away: a full sweep of timeouts would take ~2 min.
	const first = await Promise.all(Array.from({ length: 8 }, async (_, i) => knock(host, DEBUG_PORTS.first + i)))
	if (first.every((x) => x === 'silent'))
		throw new Error(`${host}: no answer — the phone is off, restarting or not on this network`)
	const open: number[] = []
	let next: number = DEBUG_PORTS.first
	const worker = async () => {
		while (next <= DEBUG_PORTS.last && !signal?.aborted) {
			const port = next++
			if ((await knock(host, port)) === 'open') open.push(port)
		}
	}
	await Promise.all(Array.from({ length: SWEEP.width }, worker))
	signal?.throwIfAborted()
	return open
}

/** An IPv4 address or dotted hostname with no port: a phone whose wireless-debugging port hwio finds itself. */
export const isPhoneHost = (phone: string) => /^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(phone)

/** A shell's exit code for a process a signal ended is this plus the signal's number. */
const SIGNALED = 128

/** Whether hwio's adb server has burst mode. Throws when a signal stopped adb: a Ctrl+C reaches it too, and its end can be heard before hwio's own signal, which must not find the command gone on. */
export const hasBurst = async () => {
	const { exitCode, stdout } = await adb$`adb host-features`.nothrow().quiet()
	if (exitCode > SIGNALED) throw new Error(`adb host-features was stopped by signal ${exitCode - SIGNALED}`)
	return stdout.toString().includes('delayed_ack')
}

/** What `adb devices` lists: a tab ends the serial, which may hold spaces; with `-l` spaces end it, and `state` runs on into the phone's properties. */
const listedPhones = (listing: string) =>
	listing
		.split('\n')
		.slice(1)
		.map((line) => line.split(line.includes('\t') ? '\t' : / +(.*)/, 2))
		.map(([serial = '', state = '']) => ({ serial, state: state.trim() }))

const adbStates = async (signal?: AbortSignal) => listedPhones(await adbText(['adb', 'devices'], signal))

/** How often a phone gone from adb's list is looked for while its stream waits to retry: one look is 10 ms on this computer and nothing on the phone (measured). */
const BACK_POLL_MS = 1000

/** Waits `ms`, or less: until `signal` aborts, or `serial` is in adb's list, which it says with true. A phone back 10 s after its link dropped streamed 12 s later, at its next retry; so, 3 s later (measured). */
export const backWithin = async (serial: string | undefined, ms: number, signal: AbortSignal) => {
	const end = Date.now() + ms
	const listed = async () =>
		(await adbStates(signal).catch(() => [])).some((phone) => phone.serial === serial && phone.state === 'device')
	while (!(await listed())) {
		if (signal.aborted || Date.now() >= end) return false
		await pause(Math.min(BACK_POLL_MS, end - Date.now()), signal)
	}
	return true
}

/** Whether a listed phone still carries commands: one that lost power stays `device` in adb's list, and a feed on it hung (seen). */
const answers = async (serial: string, signal?: AbortSignal) => {
	const timeout = AbortSignal.timeout(5000)
	return adbRun(['adb', '-s', serial, 'shell', 'true'], signal ? AbortSignal.any([signal, timeout]) : timeout)
		.then(({ code }) => code === 0)
		.catch(() => {
			signal?.throwIfAborted()
			return false
		})
}

/** Whether `adb connect` put `serial` (ip:port) on the server, ready; else it is dropped again. */
const connects = async (serial: string, signal?: AbortSignal) => {
	const timeout = AbortSignal.timeout(10_000)
	await adbRun(['adb', 'connect', serial], signal ? AbortSignal.any([signal, timeout]) : timeout).catch(() =>
		signal?.throwIfAborted(),
	)
	if ((await adbStates(signal)).some((x) => x.serial === serial && x.state === 'device')) return true
	await adbRun(['adb', 'disconnect', serial], signal)
	return false
}

/** The phone at `host` on whatever port its wireless debugging took this boot, connected; its old port's dead entry dropped first. */
const findPhone = async (host: string, signal?: AbortSignal) => {
	const own = (await adbStates(signal)).filter((x) => x.serial.startsWith(`${host}:`))
	for (const { serial, state } of own) {
		if (state === 'device' && (await answers(serial, signal))) return serial
		await adbRun(['adb', 'disconnect', serial], signal)
	}
	const ports = await openPorts(host, signal)
	for (const port of ports) {
		const serial = `${host}:${port}`
		if (await connects(serial, signal)) return serial
	}
	throw new Error(
		ports.length === 0
			? `${host}: nothing listens on ports ${DEBUG_PORTS.first}-${DEBUG_PORTS.last} — turn on wireless debugging`
			: `${host}: no adb on its open ports (${ports.join(', ')}) — pair this machine once: \`adb pair\` with the code from Wireless debugging`,
	)
}

/** An adb serial or ip:port adb already knows passes through, a bare host is swept for its port; anything else goes to the resolve command. */
export const resolvePhone = async (phone: string, resolve: string, signal?: AbortSignal) => {
	if ((await adbStates(signal)).some((x) => x.serial === phone)) return phone
	if (isPhoneHost(phone)) return findPhone(phone, signal)
	// A stopped server forgets its connections (`releasing`), so an ip:port an earlier command listed is connected again.
	if (/:\d+$/.test(phone) && isPhoneHost(phone.replace(/:\d+$/, '')) && (await connects(phone, signal))) return phone
	if (!existsSync(resolve))
		throw new Error(
			`${phone}: not in \`adb devices\`, and ${resolve ? `no resolve command at ${resolve}` : 'no resolve command is set to find it by name'} — give its address, or set "resolve" in the config`,
		)
	// One that can't be run at all is refused as a shell would say it: 126.
	const found = await adbRun([resolve, phone], signal).catch(() => {
		signal?.throwIfAborted()
		return { code: 126, stdout: '' }
	})
	if (found.code !== 0)
		throw new Error(
			`${phone}: ${resolve} could not reach it (exit ${found.code}) — wake its screen, or check wireless debugging`,
		)
	return found.stdout.trim()
}

/** Phone names the resolve command knows (`<resolve> --list`), for completion; none when it is missing or lists nothing. */
export const fleetNames = async (resolve: string) => {
	if (!existsSync(resolve)) return []
	const listed = await adb$`${resolve} --list`.nothrow().quiet()
	return listed.exitCode === 0 ? listed.text().split('\n').filter(Boolean) : []
}

/** The phones an `adb devices -l` listing has ready. */
const devices = (listing: string) =>
	listedPhones(listing)
		.filter(({ state }) => ` ${state}`.includes(' device '))
		.map(({ serial, state }) => ({ serial, model: /model:(\S+)/.exec(state)?.[1] ?? '' }))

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

/** Signals that stop an hwio: Ctrl+C, a kill, the terminal closing. */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

const [, adbHost = 'localhost', adbPort] = /^tcp:(?:(.+):)?(\d+)$/.exec(ADB_SOCKET) ?? []
/** A file per process using the adb server at `ADB_SOCKET`, named by its pid: a command line does not reliably say which processes are hwio. */
const USERS = join(CACHE_DIR, encodeURIComponent(adbPort ? `adb-${adbHost}:${adbPort}` : ADB_SOCKET))

const isAlive = (pid: number) => {
	try {
		return process.kill(pid, 0)
	} catch {
		return false
	}
}

/** Takes this process off the adb server's users; true when no other is left. False when that can't be told: another may be streaming. */
const leave = () => {
	try {
		// This process's file goes before the others are read, so of two ending together at least one sees none.
		rmSync(join(USERS, String(process.pid)), { force: true })
		const others = R.filter(readdirSync(USERS), (name) => {
			const alive = isAlive(Number(name))
			// Left by a process that was killed outright.
			if (!alive) rmSync(join(USERS, name), { force: true })
			return alive
		})
		return others.length === 0
	} catch {
		return false
	}
}

/** Stops hwio's adb server once no other process is using it: its live connections cost phones battery (~4x drain, measured). */
const release = async () => {
	if (!leave()) return
	// No server, nothing to stop: a command that reached no phone pays one refused connect.
	if (adbPort && (await knock(adbHost, Number(adbPort))) !== 'open') return
	await adb$`adb kill-server`.nothrow().quiet()
}

/** On a stop signal nothing else listens for: releases and ends the process in one go, so the command runs no further adb. */
const stopNow = (signal: NodeJS.Signals) => {
	if (process.listenerCount(signal) > 0) return
	if (leave() && Bun.which('adb'))
		Bun.spawnSync(['adb', 'kill-server'], { env: adbEnv, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
	process.kill(process.pid, signal)
}

/** Counts this process among the adb server's users and returns how to stop being one; where it can't be noted, says so and leaves the server running. */
const hold = () => {
	try {
		mkdirSync(USERS, { recursive: true })
		writeFileSync(join(USERS, String(process.pid)), '')
	} catch (error) {
		console.error(
			`warning: hwio's adb server will be left running, as this hwio can't be noted as using it: ${messageOf(error)} — make ${USERS} writable`,
		)
		return R.doNothing()
	}
	// A signal something already listens for is its to end on. Added first, `stopNow` still counts the listeners that come after.
	for (const signal of STOP_SIGNALS) if (process.listenerCount(signal) === 0) process.once(signal, stopNow)
	return release
}

/**
 * `work`, which calls `reach` before it first runs adb: from then this process is a user of hwio's adb server, released however it ends.
 * - A stop signal `work` listens for is left to it; any other releases and ends the process as it would have.
 */
export const releasing = async <T>(work: (reach: () => void) => Promise<T>) => {
	let held: (() => unknown) | undefined
	try {
		return await work(() => {
			if (ADB_SOCKET !== 'shared') held ??= hold()
		})
	} finally {
		await held?.()
	}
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
export const sweepJars = async (serial: string, owned: readonly string[], signal?: AbortSignal) => {
	const [listing, ps] = await Promise.all([
		adbRun(['adb', '-s', serial, 'shell', 'ls', '/data/local/tmp'], signal),
		adbRun(['adb', '-s', serial, 'shell', 'ps', '-A', '-o', 'ARGS'], signal),
	])
	if (listing.code !== 0 || ps.code !== 0) return
	const running = ps.stdout
		.split('\n')
		.map((line) => {
			const args = /app_process \/ \S+ (.*)$/.exec(line)?.[1]
			return args ? SERVER.parseArgs(args)?.scid : undefined
		})
		.filter((scid) => scid !== undefined)
	const stale = staleJars(
		listing.stdout.split('\n').map((file) => file.trim()),
		running,
		owned,
	)
	if (stale.length === 0) return
	await adbRun(['adb', '-s', serial, 'shell', 'rm', '-f', ...stale.map((file) => `/data/local/tmp/${file}`)], signal)
}
