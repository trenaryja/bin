import { readdir } from 'node:fs/promises'
import { type Asker, type Found, moved, numbered, slug, timedLater } from './signals'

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

/** Each of a chip's sensors of one kind, by name, and the file its value is in: named before any is read. */
const chip = async (directory: string, { kind, prefix, unit, step }: (typeof HWMON)[number]) => {
	const [name = '', files] = await Promise.all([text(`${directory}/name`), list(directory)])
	const inputs = files.filter((file) => new RegExp(String.raw`^${prefix}\d+_input$`).test(file))
	return Promise.all(
		inputs.map(async (file) => {
			const label = (await text(`${directory}/${file.replace('input', 'label')}`)) ?? file.replace('_input', '')
			return { name: `${kind}.${slug(`${name} ${label}`)}`, path: `${directory}/${file}`, unit, step }
		}),
	)
}

/** A battery, or what charges it, by the kernel's power_supply files (Documentation/ABI/testing/sysfs-class-power): micro-units, tenths of a degree; only the files of what `wants` names. */
const supply = async (directory: string, wants: Asker['wants']): Promise<Found[]> => {
	const of = (file: string) => number(`${directory}/${file}`)
	const scaled = (file: string, step: number) => async () => (await of(file)) * step
	const health = async () => {
		const [full, made] = await Promise.all(
			['charge', 'energy'].map(async (kind) => [await of(`${kind}_full`), await of(`${kind}_full_design`)] as const),
		).then((pairs) => pairs.find(([holds]) => !Number.isNaN(holds)) ?? [NaN, NaN])
		return (full / made) * 100
	}
	const battery = (await text(`${directory}/type`)) === 'Battery'
	const told: [name: string, read: () => Promise<number | boolean>, unit?: string][] = battery
		? [
				['battery', () => of('capacity'), '%'],
				['charging', async () => (await text(`${directory}/status`)) === 'Charging'],
				['battery.health', health, '%'],
				['battery.cycles', () => of('cycle_count')],
				['battery.voltage', scaled('voltage_now', 1e-6), 'V'],
				['battery.current', scaled('current_now', 1e-6), 'A'],
				['temperature.battery', scaled('temp', 0.1), 'Cel'],
			]
		: [['plugged', async () => (await of('online')) === 1]]
	return Promise.all(
		told
			.filter(([name]) => wants(name))
			.map(async ([name, read, unit]) => ({ name, value: await read(), ...(unit && { unit }) })),
	)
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

const under = async <T>(directory: string, read: (directory: string) => Promise<T[]>) => {
	const names = (await list(directory)).toSorted()
	return (await Promise.all(names.map((name) => read(`${directory}/${name}`)))).flat()
}

/** Every chip's sensors of one kind that `wants` names, numbered before any is left out: a name is the same whatever else is asked. */
const sensors = async (root: string, kind: (typeof HWMON)[number], wants: Asker['wants']): Promise<Found[]> => {
	const listed = numbered(await under(`${root}/hwmon`, (directory) => chip(directory, kind)))
	return Promise.all(
		listed
			.filter(({ name }) => wants(name))
			.map(async ({ name, path, unit, step }) => ({ name, value: (await number(path)) * step, unit })),
	)
}

/** A Linux computer's signals, from the files under `root` any user may read: every hwmon chip's temperatures, fans, voltages, currents and power, each battery and charger (several chargers: plugged when any is), and the bytes each network interface and disk has moved since it started. */
export const linuxSignals = (ask: Asker, root = '/sys/class') => {
	const parts = [
		...HWMON.map((kind) => ({ read: () => sensors(root, kind, ask.wants), ...ask(kind.kind) })),
		{
			read: () => under(`${root}/power_supply`, (directory) => supply(directory, ask.wants)),
			...ask('battery', 'charging', 'plugged', 'temperature'),
		},
		{ read: () => under(`${root}/net`, link), ...ask('network') },
		{ read: () => under(`${root}/block`, disk), ...ask('disk') },
	]
	return () =>
		timedLater(async () => {
			const found = (await Promise.all(parts.map(({ read, due }) => (due() ? read() : Promise.resolve([]))))).flat()
			const anyPlugged = found.some(({ name, value }) => name === 'plugged' && value === true)
			const [first, ...chargers] = found.filter(({ name }) => name === 'plugged')
			return numbered(
				found
					.filter((signal) => !chargers.includes(signal) && !Number.isNaN(signal.value))
					.map((signal) => (signal === first ? { ...signal, value: anyPlugged } : signal)),
			)
		})
}
