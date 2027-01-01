import { readdir } from 'node:fs/promises'
import { type Found, moved, numbered, slug, timedLater } from './signals'

/** The kernel's hwmon files (Documentation/hwmon/sysfs-interface): each kind's file prefix, its unit, and what one of the file's steps is in it. */
const HWMON = [
	{ kind: 'temperature', prefix: 'temp', unit: 'Cel', step: 1e-3 },
	{ kind: 'fan', prefix: 'fan', unit: '/min', step: 1 },
	{ kind: 'voltage', prefix: 'in', unit: 'V', step: 1e-3 },
	{ kind: 'current', prefix: 'curr', unit: 'A', step: 1e-3 },
	{ kind: 'power', prefix: 'power', unit: 'W', step: 1e-6 },
] as const

const text = (path: string) =>
	Bun.file(path)
		.text()
		.then((read) => read.trim())
		.catch(() => undefined)
const number = async (path: string) => {
	const read = await text(path)
	return read ? Number(read) : NaN
}
const list = (directory: string) => readdir(directory).catch((): string[] => [])

const chip = async (directory: string): Promise<Found[]> => {
	const [name = '', files] = await Promise.all([text(`${directory}/name`), list(directory)])
	const read = HWMON.flatMap(({ kind, prefix, unit, step }) =>
		files
			.filter((file) => new RegExp(String.raw`^${prefix}\d+_input$`).test(file))
			.map(async (file) => {
				const label = (await text(`${directory}/${file.replace('input', 'label')}`)) ?? file.replace('_input', '')
				return {
					name: `${kind}.${slug(`${name} ${label}`)}`,
					value: (await number(`${directory}/${file}`)) * step,
					unit,
				}
			}),
	)
	return Promise.all(read)
}

/** A battery, or what charges it, by the kernel's power_supply files (Documentation/ABI/testing/sysfs-class-power): micro-units, tenths of a degree. */
const supply = async (directory: string): Promise<Found[]> => {
	const of = (file: string) => number(`${directory}/${file}`)
	if ((await text(`${directory}/type`)) !== 'Battery') return [{ name: 'plugged', value: (await of('online')) === 1 }]
	const [full, made] = await Promise.all(
		['charge', 'energy'].map(async (kind) => [await of(`${kind}_full`), await of(`${kind}_full_design`)] as const),
	).then((pairs) => pairs.find(([holds]) => !Number.isNaN(holds)) ?? [NaN, NaN])
	return [
		{ name: 'battery', value: await of('capacity'), unit: '%' },
		{ name: 'charging', value: (await text(`${directory}/status`)) === 'Charging' },
		{ name: 'battery.health', value: (full / made) * 100, unit: '%' },
		{ name: 'battery.cycles', value: await of('cycle_count') },
		{ name: 'battery.voltage', value: (await of('voltage_now')) * 1e-6, unit: 'V' },
		{ name: 'battery.current', value: (await of('current_now')) * 1e-6, unit: 'A' },
		{ name: 'temperature.battery', value: (await of('temp')) * 0.1, unit: 'Cel' },
	]
}

/** The bytes a network interface has received and sent, by the kernel's statistics files (Documentation/ABI/testing/sysfs-class-net-statistics). */
const link = async (directory: string) =>
	moved(
		`network.${directory.slice(directory.lastIndexOf('/') + 1)}`,
		['received', 'sent'],
		await Promise.all(['rx_bytes', 'tx_bytes'].map((file) => number(`${directory}/statistics/${file}`))),
	)

/** The kernel's sector, whatever the disk's own (Documentation/block/stat.rst). */
const SECTOR_BYTES = 512
/** The bytes read from and written to a whole disk, the third and seventh numbers of its `stat` file, in sectors; a partition, which has a `partition` file, is in its disk's. */
const disk = async (directory: string) => {
	const [stat = '', part] = await Promise.all([text(`${directory}/stat`), text(`${directory}/partition`)])
	const sectors = stat.split(/\s+/).map(Number)
	const bytes = [sectors[2], sectors[6]].map((count = 0) => count * SECTOR_BYTES)
	return part === undefined
		? moved(`disk.${directory.slice(directory.lastIndexOf('/') + 1)}`, ['read', 'written'], bytes)
		: []
}

const under = async (directory: string, read: (directory: string) => Promise<Found[]>) => {
	const names = (await list(directory)).toSorted()
	return (await Promise.all(names.map((name) => read(`${directory}/${name}`)))).flat()
}

/** A Linux computer's signals, from the files under `root` any user may read: every hwmon chip's temperatures, fans, voltages, currents and power, each battery and charger (several chargers: plugged when any is), and the bytes each network interface and disk has moved since it started. */
export const linuxSignals = (root = '/sys/class') =>
	timedLater(async () => {
		const found = (
			await Promise.all(
				(
					[
						['hwmon', chip],
						['power_supply', supply],
						['net', link],
						['block', disk],
					] as const
				).map(([kind, read]) => under(`${root}/${kind}`, read)),
			)
		).flat()
		const anyPlugged = found.some(({ name, value }) => name === 'plugged' && value === true)
		const [first, ...chargers] = found.filter(({ name }) => name === 'plugged')
		return numbered(
			found
				.filter((signal) => !chargers.includes(signal) && !Number.isNaN(signal.value))
				.map((signal) => (signal === first ? { ...signal, value: anyPlugged } : signal)),
		)
	})
