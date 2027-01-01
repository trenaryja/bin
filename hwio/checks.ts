import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { deviceReadings } from './computed'
import { type ConfigFile, optionsOfRule } from './config'
import type { Devices } from './devices'
import { formatJudged, judge, readingOf, readsOf, RuleTiming, type Value } from './rules'
import { type Rates, SENSORS } from './signals'
import { checkTime, formatTime, systemMs, timeServers } from './time'
import { installHint } from './tools'

/** Every device there is to ask: the computers, then the phones connected; `warn` hears why no phone is listed. */
export const everyDevice = async (
	{ computers, connectedPhones }: Pick<Devices, 'computers' | 'connectedPhones'>,
	warn: (line: string) => void,
) => {
	if (!Bun.which('adb')) warn(`no phone is listed: ${installHint('adb')}`)
	return [...computers.map((serial) => ({ serial, model: '' })), ...(await connectedPhones())]
}

/** `hwio time`. */
export const time = async (servers: string, json: boolean) => {
	const check = await checkTime(timeServers(servers))
	const nowMs = systemMs()
	const utc = new Date(nowMs + (check?.offsetMs ?? 0)).toISOString()
	console.log(json ? JSON.stringify({ utc, ...check }, undefined, 2) : formatTime(check, nowMs))
}

/**
 * `hwio rules [<device>…]`: each of the file's rules judged now for each device, with every test and the reading it met; `for` and what a rule changes need a running `hwio up`.
 * Each device is asked once, for only the readings the rules name of it; one that can't be read leaves its readings unknown, and says why.
 */
export const checkRules = async (
	devices: readonly string[],
	{ rules = [] }: Pick<ConfigFile, 'rules'>,
	{ open, time: servers, json }: { open: Parameters<typeof deviceReadings>[0]; time: string; json: boolean },
) => {
	if (rules.length === 0) return void console.log('no rules: list them under "rules" in the config file')
	const asked = new Map<string, Set<string>>()
	for (const device of devices)
		for (const [from, names] of R.entries(readsOf(rules, device)))
			asked.set(from, new Set([...(asked.get(from) ?? []), ...names]))
	const readings = deviceReadings(open, servers)
	const stop = new AbortController()
	const failed = new Map<string, string>()
	const found = new Map<string, Map<string, Value>>()
	await Promise.all(
		Array.from(asked, async ([device, names]) => {
			const rates: Rates = { named: Array.from(names, (name) => [name, 0] as const) }
			try {
				for await (const pass of readings.read(device, rates, { once: true, signal: stop.signal }))
					found.set(device, new Map(pass.map(({ name, value }) => [name, value])))
			} catch (error) {
				failed.set(device, messageOf(error))
			}
		}),
	)
	await readings.close()
	const now = new Date()
	const read = (device: string, name: string) => readingOf(found.get(device) ?? new Map(), name).value
	const judged = rules.map((rule) => ({
		...R.pick(rule, R.keys(RuleTiming)),
		options: optionsOfRule(rule),
		devices: devices.map((device) => ({ device, ...judge(rule.when, { device, now, read }) })),
	}))
	if (json) return void console.log(JSON.stringify({ rules: judged, unread: Object.fromEntries(failed) }, undefined, 2))
	const width = Math.max(...devices.map((device) => device.length))
	for (const [index, rule] of judged.entries()) {
		console.log(
			`${index + 1}. ${JSON.stringify(R.omit(rule, ['devices', 'options']))} -> ${JSON.stringify(rule.options)}`,
		)
		for (const { device, ...verdict } of rule.devices)
			console.log(`   ${device.padEnd(width)}  ${formatJudged(verdict)}`)
	}
	for (const [device, why] of failed) console.error(`${device}:${SENSORS} was not read: ${why}`)
	for (const [device, names] of asked)
		for (const name of names) {
			const { named } = readingOf(found.get(device) ?? new Map(), name)
			if (named) console.error(`${device}: ${name} is ${named.length} readings, name one: ${named.join(', ')}`)
		}
}
