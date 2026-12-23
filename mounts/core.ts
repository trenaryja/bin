import { $ } from 'bun'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'

/** Hidden on purpose: Raycast's file index crawls visible home folders, and with them the whole remote disk. */
export const MOUNTS_ROOT = join(homedir(), '.mounts')
export const CONFIG_FILE = join(homedir(), '.config', 'mounts.json')
const LOG_DIR = join(homedir(), 'Library', 'Logs', 'mounts')

const Config = z.record(
	z.string().regex(/^[\w.-]+$/, 'device names become folder names: letters, digits, . _ - only'),
	z.object({ ssh: z.string(), path: z.string().default('') }),
)

export const loadDevices = () => {
	if (!existsSync(CONFIG_FILE)) throw new Error(`no config at ${CONFIG_FILE} — see mounts --help`)
	return R.entries(Config.parse(JSON.parse(readFileSync(CONFIG_FILE, 'utf8')))).map(([name, device]) => ({
		name,
		...device,
	}))
}

type Device = ReturnType<typeof loadDevices>[number]

const mountPoint = (name: string) => join(MOUNTS_ROOT, name)

const isMounted = async (name: string) =>
	(await $`mount`.text()).split('\n').some((line) => line.includes(` on ${mountPoint(name)} (`))

/** A Force Eject unmounts without stopping rclone, so its process is found by mount point, not by mount. */
const rclonePids = async (name: string) =>
	(await $`pgrep -lf ${'rclone nfsmount'}`.nothrow().text())
		.split('\n')
		.filter((line) => line.includes(` ${mountPoint(name)} `))
		.map((line) => Number(line.split(' ', 1)[0]))

const stopRclone = async (name: string) => {
	const pids = await rclonePids(name)
	for (const pid of pids) process.kill(pid)
	for (let attempt = 0; attempt < 20 && (await rclonePids(name)).length; attempt++) await Bun.sleep(250)
}

export const status = async (device: Device) => {
	if (await isMounted(device.name)) return 'mounted'
	return (await rclonePids(device.name)).length ? 'stale rclone process (mounts down cleans it)' : 'not mounted'
}

export const up = async ({ name, ssh, path }: Device) => {
	if (await isMounted(name)) return `${name}: already mounted at ${mountPoint(name)}`
	if (!Bun.which('rclone')) throw new Error('rclone not found — brew install rclone')
	// Without this, an offline device makes rclone retry for ~3.5 minutes before failing (measured).
	const probe = await $`ssh -o ConnectTimeout=5 -o BatchMode=yes ${ssh} true`.nothrow().quiet()
	if (probe.exitCode !== 0) throw new Error(`${name}: unreachable over ssh ${ssh}`)

	await stopRclone(name)
	mkdirSync(mountPoint(name), { recursive: true })
	mkdirSync(LOG_DIR, { recursive: true })
	const log = join(LOG_DIR, `${name}.log`)
	const rclone = Bun.spawn(
		[
			'rclone',
			'nfsmount',
			`:sftp:${path}`,
			mountPoint(name),
			// rclone's built-in ssh rejects hosts whose known_hosts entry is keyed by IP; the system ssh honors ~/.ssh/config.
			`--sftp-ssh=ssh ${ssh}`,
			'--vfs-cache-mode=full',
			// Default 5m hid files created on the remote for minutes (measured).
			'--dir-cache-time=10s',
			// Default hard,nointr left a `find /` unkillable inside a stalled mount, hanging every lsof with it (happened).
			'--option=soft',
			'--option=intr',
			`--volname=${name}`,
			'--daemon',
			`--log-file=${log}`,
		],
		// The daemon inherits any pipe it's handed, and holding it open would block this call until eject.
		{ stdio: ['ignore', 'ignore', 'ignore'] },
	)
	if ((await rclone.exited) !== 0) throw new Error(`${name}: rclone failed — see ${log}`)
	return `${name}: mounted at ${mountPoint(name)}`
}

export const down = async ({ name }: Device, force: boolean) => {
	if (await isMounted(name)) {
		const unmounted = await $`diskutil unmount ${force ? ['force'] : []} ${mountPoint(name)}`.nothrow().quiet()
		if (unmounted.exitCode !== 0) throw new Error(`${name}: in use — close what's using it, or pass --force`)
	}

	await stopRclone(name)
	return `${name}: unmounted`
}
