#!/usr/bin/env bun
import { runCLI } from '@/lib'
import { messageOf } from '@trenaryja/config'
import { CONFIG_FILE, down, loadDevices, MOUNTS_ROOT, status, up } from './core'

const USAGE = `Usage: mounts [status | up [<device>...] | down [<device>...] [--force]]

Mounts other machines' disks as Finder folders at ${MOUNTS_ROOT}/<device>, over ssh via rclone.
Nothing runs in the background while unmounted; Finder's Eject stops everything.
No device named -> every device in the config.

Config: ${CONFIG_FILE}
  {
    "<device>": { "ssh": "<host from ~/.ssh/config>", "path": "<remote dir, default: home>" }
  }

Needs rclone (brew install rclone) and key-based ssh to each device.

Options:
  --force      down: eject even if something has files open
  -h, --help   Show this help`

const COMMANDS = ['status', 'up', 'down'] as const

const exitWith = (message: string) => {
	console.error(`error: ${message}`)
	process.exit(2)
}

async function main() {
	const args = process.argv.slice(2)
	if (args.includes('-h') || args.includes('--help')) {
		console.log(USAGE)
		return
	}
	const [command = 'status', ...rest] = args
	const names = rest.filter((arg) => arg !== '--force')
	const unknown = rest.filter((arg) => arg.startsWith('-') && arg !== '--force')

	if (COMMANDS.every((known) => known !== command) || unknown.length)
		return exitWith(`unknown ${unknown.length ? `flag: ${unknown.join(' ')}` : `command: ${command}`}\n\n${USAGE}`)

	const devices = await Promise.try(loadDevices).catch((error: unknown) => exitWith(messageOf(error)))
	const missing = names.filter((name) => devices.every((device) => device.name !== name))
	if (missing.length) return exitWith(`not in ${CONFIG_FILE}: ${missing.join(', ')}`)
	const picked = names.length ? devices.filter((device) => names.includes(device.name)) : devices

	const failures: string[] = []
	for (const device of picked)
		await (
			command === 'status'
				? status(device).then((state) => `${device.name}: ${state}`)
				: command === 'up'
					? up(device)
					: down(device, rest.includes('--force'))
		)
			.then(console.log)
			.catch((error: unknown) => {
				console.error(messageOf(error))
				failures.push(device.name)
			})
	if (failures.length) process.exit(1)
}

runCLI(main)
