#!/usr/bin/env bun
import { runCLI } from '@/lib'
import { messageOf } from '@trenaryja/config'
import { parseArgs } from 'node:util'
import * as R from 'remeda'
import { fleetNames, hasBurst, releasing } from './adb'
import { checkRules, everyDevice, time } from './checks'
import { complete, SHELLS, ZSH_COMPLETION } from './completion'
import { deviceReadings } from './computed'
import {
	checkFlags,
	computersIn,
	type ConfigFile,
	configPath,
	configReport,
	configSchema,
	failoverChains,
	formatConfig,
	loadConfig,
	resolveOptions,
} from './config'
import { adjustSession, controlSession, orientSession, sessionRunning, tsUrl } from './control'
import { CONTROLS, parseSettings, RAW_HELP, SET_OPTIONS, SET_SWITCHES } from './controls'
import {
	AUTO,
	type Command,
	COMPUTER_STREAMS,
	deviceOf,
	type Feed,
	FEED_COMMANDS,
	feedSpec,
	isCommand,
	LOCAL,
	parseFeed,
	parseOrient,
	parseStreamOptions,
	PHONE_OPTIONS,
	SNAP_OPTIONS,
	STREAM_NAMES,
	uniqueFeeds,
	UP_OPTIONS,
	type UpOptions,
} from './core'
import { type Devices, openDevices } from './devices'
import { heldRules } from './heldRules'
import { formatLog, type Log, LOG_FORMATS } from './log'
import { needsLeave } from './macSignals'
import { runMenu } from './menu'
import { obsRequest, offerFeeds } from './obs'
import { becomeApp } from './ownApp'
import { catFeed, catReadings, snapFeed, snapPhoto, snapReadings, stopSignal, watchEvents } from './pipes'
import { serveSession } from './serve'
import { startSession } from './session'
import { CARRIED_HELP, checkReadings, SENSORS } from './signals'
import { formatStatus, sessionText } from './status'

const flagHelp = (options: Record<string, { default: string | boolean; help: string }>) =>
	R.entries(options)
		.map(
			([name, { default: value, help }]) =>
				`  --${name.padEnd(8)} ${help}${value === false ? '' : `\n             (default: ${value}${PHONE_OPTIONS.some((option) => option === name) ? '; per device in the config file' : ''})`}`,
		)
		.join('\n')

const FEED = '<device>[:<stream>]'

const USAGE = `Usage: hwio up [${FEED}...] [options]
       hwio on ${FEED}... [--port <n>]
       hwio off [${FEED}...] [--port <n>]
       hwio ls [--json] [--port <n>]
       hwio watch [--json] [--port <n>]
       hwio cat ${FEED} [--mute] [--clock] [options] | <player>
       hwio url ${FEED} [--mute] [--readings <rates>] [--port <n>]
       hwio snap ${FEED} [--photo] [options] > frame.jpg
       hwio orient <phone> [auto|follow|portrait|landscape|0|90|180|270] [--port <n>]
       hwio set ${FEED} [<setting>=<value>...] [--over <ms>] [--port <n>]
       hwio status [<device>...] [--json]
       hwio time [--json] [--time <servers>]
       hwio config [<device>...] [--json] [--schema] [options]
       hwio obs [options]
       hwio obs <Request> [<json>]
       hwio completions zsh

up      Runs feeds for anything on this computer to read, no phone app and no window, until Ctrl+C (or q).
        A feed is one thing a device streams. A phone: ${STREAM_NAMES.join(', ')} (sound is all it plays,
        Android 12+; its speaker goes quiet meanwhile), or a lens (ultrawide, tele, front-wide…); named by its
        adb serial, ip:port, or a name --resolve knows; back unless named. This computer, by its name or \`${LOCAL}\`:
        ${COMPUTER_STREAMS.join(', ')} (the system's default camera and mic, the main screen, all it plays),
        or another by name, such as one app's sound (sound-music); camera unless named. Played on the computer
        it comes from, its sound is heard twice: --mute, or read it elsewhere. Another computer: the same, by
        its name in the config file. \`hwio status\` lists every device's.
        A feed streams while it is on or something reads it; naming one here turns it on. It answers at
        http://127.0.0.1:${UP_OPTIONS.port.default}: open that for a page of every feed, any other path lists the addresses.
        Feeds go on and off at any time while the rest keep streaming: on a TTY with a menu of every fleet
        phone, on that page, anywhere with \`hwio on|off\`. A feed that drops (phone asleep, rebooting, off
        Wi-Fi) keeps retrying until it's back or nothing wants it.
on      Turns feeds on in the running \`hwio up\`; answers once they're live or failing.
off     Turns feeds off (none named: all); one something still reads streams until its reader leaves.
        on|off - reads feeds from stdin, e.g. \`echo my-phone:mic | hwio on -\`.
ls      The running session's feeds and their state. --json for scripts.
watch   The running session's feeds, phone health and rules as they change, from the current state on, until
        Ctrl+C. --json prints one JSON object per line (NDJSON), for jq or alerts.
cat     A feed as MPEG-TS on stdout, playable from its first byte, until the reader closes or Ctrl+C:
        \`| ffplay -\`, \`| iina --stdin\`, \`> door.ts\`, \`| ffmpeg -i - -c copy -f segment …\`. A camera
        carries its phone's mic in sync, a screen the sound it plays (--mute: picture only). Shares the running
        \`hwio up\`'s stream, else runs one of its own. It survives phone restarts, resuming at the next keyframe.
        --clock is for a program reading ${LOCAL} feeds from another computer, as hwio does: stderr says the size, and
        answers each \`clock <id>\` line on stdin with \`clock <id> <ns> <ns>\`, the clock the stream's times are on;
        stdin's end stops it.
${CARRIED_HELP}
        ${SENSORS} is the feed every device has, of what it reports of itself: temperatures, fans, battery, power,
        light, lid, screen, Wi-Fi and cell signal, load, each core's use, memory, disk room, a phone's every sensor (motion,
        compass, pressure, light…) and location, as far as its system tells. JSON lines, one reading each, a pass
        every --every seconds, or each reading at its own (--every 1,accelerometer=0,light=5,gyroscope=off):
        {"at","errorMs","device","name","value","unit"}. \`at\` is true time (UTC, see time) and
        errorMs how far off it can be, absent while no time server answers; units are UCUM's codes (Cel, %, W, lx,
        deg, dB[mW], By…). \`hwio cat ${LOCAL}:${SENSORS} | jq 'select(.name == "battery")'\`
        Through a running \`hwio up\`, all who ask share one read of a device (ls lists them), dated by its --time.
url     The address the running \`hwio up\` serves a feed at, as cat gives it, for players that open URLs:
        \`iina "$(hwio url spare-phone)"\`, VLC.
snap    One frame of a camera or screen feed on stdout, decoded by ffmpeg; same sources as cat. Of ${SENSORS}:
        one pass of its readings. --photo takes a phone camera's own full-sensor photo instead, as JPEG or the
        sensor's raw file: \`hwio snap my-phone:tele --photo --format dng > porch.dng\`
orient  Points a phone's cameras another way in the running \`hwio up\`, live (~1.5 s gap, the mic
        untouched); no value prints each phone's. See --orient. The menu's r key cycles it.
set     Changes a camera feed's picture in the running \`hwio up\`, live, kept across restarts:
        \`hwio set my-phone zoom=2x focus=2m --over 3000\`. Every lens of that camera follows; the phone refuses
        what the camera can't do and clamps what it can only partly do, logging why. No settings: prints the
        feed's. A setting at its reset value (auto, off, 0) is forgotten.
status  Every computer's cameras, mics and screens; connected phones, their lenses with zoom, whether back
        + front stream at once, and the largest photo of each lens (snap --photo), per format. Devices named:
        those alone. --json adds labels, ids, sizes, frame rates and focal lengths.
rules   Each of the config file's rules judged now for each device (or those named): true, not, or unknown,
        with every test and the reading it met. --json for scripts. A running \`hwio up\` holds them for each
        device with a feed: \`ls\` lists those that hold, \`watch\` each start and end.
time    True time (UTC) now, how far off it can be, and which server said so; this computer's own clock,
        unchecked, when none answers. --json for scripts: utc, offsetMs, errorMs, source.
config  The options each device runs with: the flag typed, else the device's entry in the config file, else
        the file's top level, else the default. Devices named, else every one the file names. --schema
        prints the file's JSON Schema: save it beside the file and set "$schema" to it for editor completion.
obs     Gives OBS every feed as a source of its own, hidden in a scene called hwio, for your scenes to take as
        existing Browser sources; which show, where and how big is OBS's to say. Each streams while a scene shows
        it. For an instant cut to one: \`hwio on\` it, and untick its "Shutdown source when not visible".
        Starts OBS in the background if needed, and a \`hwio up\` (same options) unless one runs; ends with OBS.
        With a request, sends that instead, any of obs-websocket v5, and prints the JSON reply:
        hwio obs StartVirtualCam, hwio obs SetCurrentProgramScene '{"sceneName":"desk"}'
completions  Prints the shell hook that tab-completes commands, flags and fleet phone names (from
        --resolve's --list); add \`eval "$(hwio completions zsh)"\` to ~/.zshrc after compinit.

Options (up, obs, cat, snap, config; orient changes live with \`hwio orient\`; a computer's streams take size, fps,
bitrate and codec):
${flagHelp(UP_OPTIONS)}

adb: hwio runs its own adb server (tcp:localhost:5039, burst mode on), so another tool's \`adb kill-server\` can't drop
  feeds; $HWIO_ADB_SERVER_SOCKET moves it (adb's ADB_SERVER_SOCKET form), \`shared\` uses adb's own. The last hwio to exit stops it.

Config file ($HWIO_CONFIG, else ~/.config/hwio/config.json; missing = defaults): any option above as a key, plus
  "devices": { "<device>": { ${PHONE_OPTIONS.map((name) => `"${name}"`).join(', ')} } } for one device's own, by
  the name its feeds use; values are strings, as the flags take them. A flag overrides the file.
  "devices": { "studio-mac": { "command": "ssh studio-mac hwio" } } makes that computer's cameras, mics and screens
  feeds here: \`studio-mac:camera\`. The command runs the hwio there with no question asked (an SSH key, say), its words
  split at spaces, no shell between. A computer ignores the command under its own name, so all can share one file.

Options (snap):
${flagHelp(SNAP_OPTIONS)}

Options (set):
${flagHelp(SET_OPTIONS)}
${R.entries(SET_SWITCHES)
	.map(([name, { help }]) => `  --${name.padEnd(8)} ${help}`)
	.join('\n')}

Settings (set; ~ eases with --over):
${R.entries(CONTROLS)
	.map(([key, control]) => `  ${`${key}${'eases' in control ? ' ~' : ''}`.padEnd(11)}${control.help}`)
	.join('\n')}
  ${'a.b.c'.padEnd(11)}${RAW_HELP}
  -h, --help  Show this help`

const warn = (line: string) => console.error(line)
/** The config file for a command that does without a broken one; `heard` is told what is wrong with it. */
const readConfig = (heard: (problem: string) => void = warn): ConfigFile => {
	try {
		return loadConfig(configPath())
	} catch (error) {
		heard(messageOf(error))
		return {}
	}
}
/** A pipe verb's log: people read its stderr while its stdout carries the stream. */
const textLog: Log = (msg, fields) => warn(formatLog('text', msg, fields))

/** A mistyped word gets the synopsis, not every page of help. */
const usageError = (message: string) => {
	console.error(
		`error: ${message}\n\n${USAGE.split('\n\n', 1)[0]}\n\n\`hwio --help\` explains each command, option and setting.`,
	)
	process.exit(2)
}

/** For a command that opens this computer's cameras, mics or screens, or hears what is near it over Bluetooth: `becomeApp`, else on as whatever app started it. */
const askAsHwio = (log: Log) => {
	try {
		becomeApp()
	} catch (error) {
		log(`macOS asks for its cameras, mics and screens under the app hwio runs in, not hwio: ${messageOf(error)}`, {
			level: 'warning',
		})
	}
}

/** Burst mode lets adb keep many packets in flight over Wi-Fi rather than one per round trip; without it a Pixel 5a at 16 Mbit/s managed 19 fps, not 60 (measured). */
const warnNoBurst = async (feeds: readonly Feed[], { isPhone, reach }: Devices, log: Log) => {
	// None named yet: the menu may turn a phone's on.
	const mayNeedPhone = feeds.length === 0 || feeds.some(({ phone }) => isPhone(phone))
	if (!mayNeedPhone || !Bun.which('adb')) return
	reach()
	if (!(await hasBurst()))
		log(
			'adb is running without burst mode, which caps Wi-Fi streams well below 60 fps: `adb kill-server && ADB_BURST_MODE=1 adb start-server` (set ADB_BURST_MODE=1 in your shell profile to keep it)',
			{ level: 'warning' },
		)
}

const stdinWords = async () => (await Bun.stdin.text()).split(/\s+/).filter(Boolean)

/** `specs` as feeds; `readings` says the command takes a sensors feed, which carries readings where the rest carry frames. */
const parseFeeds = async (specs: string[], { isPhone }: Devices, readings = false) => {
	const feeds = await Promise.try(() => uniqueFeeds(specs.map((spec) => parseFeed(spec, isPhone)))).catch(
		(error: unknown) => usageError(messageOf(error)),
	)
	const read = readings ? undefined : feeds.find(({ stream }) => stream === SENSORS)
	return read
		? usageError(`${feedSpec(read)} is readings, not frames: \`hwio cat ${feedSpec(read)}\` prints them`)
		: feeds
}

type UpSetup = {
	/** The session's options. */
	options: UpOptions
	/** One device's (config `devices`, under the flags typed). */
	optionsOf: (device: string, held?: Parameters<typeof resolveOptions>[3]) => UpOptions
	rules: ConfigFile['rules']
	devices: Devices
	chains: ReturnType<typeof failoverChains>
}

/** `hwio up`, until told to stop or `beside`, what it runs for, ends. */
const up = async (
	specs: string[],
	{ options, optionsOf, rules, devices, chains }: UpSetup,
	beside: (signal: AbortSignal, log: Log) => Promise<void> = () => new Promise(R.doNothing()),
) => {
	const feeds = await parseFeeds(specs, devices)
	// Flags and config were checked against the choices (`checkFlags`, `loadConfig`).
	const format = LOG_FORMATS.find((name) => name === options['log-format']) ?? UP_OPTIONS['log-format'].default
	let print = warn
	const log: Log = (msg, fields) => print(formatLog(format, msg, fields))
	askAsHwio(log)
	await Promise.try(() => parseStreamOptions(options, AUTO)).catch((error: unknown) => usageError(messageOf(error)))
	await warnNoBurst(feeds, devices, log)
	const readings = deviceReadings(devices, options.time, (line, phone) => log(line, { level: 'warning', phone }))
	const held = heldRules({ rules, readings, log })
	const session = startSession({
		devices,
		options: (device) => parseStreamOptions(optionsOf(device, held.of(device)), AUTO),
		rules: held,
		chains,
		lingerMs: Number(options.linger) * 1000,
		readings,
		log,
	})
	const server = await serveSession({ session, port: Number(options.port), devices, readings, log })
	const over = new AbortController()
	try {
		const tty = process.stdin.isTTY && process.stderr.isTTY
		const menu = tty ? runMenu(await devices.phoneNames(), session) : undefined
		if (menu) print = menu.log
		log(
			`Every feed is at ${server.url}: open it to see them. \`hwio on|off ${FEED}\` changes them, \`hwio ls\` lists them; Ctrl+C stops.`,
		)
		const signal = stopSignal()
		const stopped = new Promise((resolve) => {
			signal.addEventListener('abort', resolve, { once: true })
		})
		if (feeds.length > 0) void session.set(feeds, true)
		await Promise.race([stopped, beside(over.signal, log), ...(menu ? [menu.done] : [])])
		print = warn
	} finally {
		over.abort()
		await server.stop()
		log('stopping…')
		held.close()
		await Promise.all([session.close(), readings.close()])
	}
}

const status = async (names: string[], { json, resolve }: { json: boolean; resolve?: string }, reach: () => void) => {
	const file = readConfig()
	const devices = openDevices(file, resolve ?? resolveOptions(file, {}).resolve, reach)
	const asked =
		names.length > 0 ? names.map((name) => ({ serial: deviceOf(name), model: '' })) : await everyDevice(devices, warn)
	const found = await Promise.all(asked.map(({ serial, model }) => devices.statusOf(serial, model)))
	console.log(json ? JSON.stringify(found, undefined, 2) : formatStatus(found))
}

const completeWords = async (words: string[]) => {
	const flag = words.indexOf('--resolve')
	// Quiet: the command itself says what is wrong with the file.
	const file = readConfig(R.doNothing())
	const resolve = (flag === -1 ? undefined : words[flag + 1]) ?? resolveOptions(file, {}).resolve
	const [command] = words
	const takesPhones =
		isCommand(command) && (['orient', 'status', 'rules', 'config'].includes(command) || FEED_COMMANDS.has(command))
	const phones = takesPhones ? await fleetNames(resolve) : []
	for (const candidate of complete(words, { phones, computers: computersIn(file) })) console.log(candidate)
}

const switchFeeds = async (
	command: 'on' | 'off',
	words: string[],
	{ devices, ...values }: { port: number; json: boolean; devices: Devices },
) => {
	const specs = words.includes('-') ? [...words.filter((word) => word !== '-'), ...(await stdinWords())] : words
	if (command === 'on' && specs.length === 0) return usageError(`hwio on needs feeds: ${FEED}...`)
	const feeds = await parseFeeds(specs, devices)
	const to = command === 'on'
	console.log(sessionText(await controlSession(values.port, { feeds: feeds.map(feedSpec), to }), values.json))
}

const pipeFeed = async (
	command: 'cat' | 'url' | 'snap',
	words: string[],
	{ optionsOf, devices }: Pick<UpSetup, 'optionsOf' | 'devices'>,
	values: { photo: boolean; format: string; timeout: string; orient?: string; mute: boolean; clock: boolean },
) => {
	const [feed, ...extra] = words.length === 1 ? await parseFeeds(words, devices, command !== 'url') : []
	if (!feed || extra.length > 0) return usageError(`hwio ${command} takes one feed: ${FEED}`)
	const options = optionsOf(feed.phone)
	if (command === 'snap' && values.photo) return snapPhoto(feed, values, { options, devices, log: textLog })
	if (command !== 'url' && needsLeave(feed, options.every, devices)) askAsHwio(textLog)
	if (feed.stream === SENSORS) {
		const setup = { options, devices, log: textLog }
		return command === 'snap' ? snapReadings(feed.phone, values.timeout, setup) : catReadings(feed.phone, setup)
	}
	if (command === 'url') {
		const port = Number(options.port)
		await controlSession(port)
		return void console.log(tsUrl(port, feed, { sound: !values.mute, readings: options.readings }))
	}
	// One frame needs no frame rate, and asking adb could stall before `snap`'s --timeout starts.
	if (command === 'cat') await warnNoBurst([feed], devices, textLog)
	const setup = { options, devices, log: textLog }
	return command === 'cat' ? catFeed(feed, values, setup) : snapFeed(feed, values, setup)
}

const orient = async ([name, value, ...extra]: string[], port: number) => {
	if (extra.length > 0) return usageError('hwio orient takes a phone and an orientation')
	const phone = name && deviceOf(name)
	if (phone && value) {
		const turn = await Promise.try(() => parseOrient(value)).catch((error: unknown) => usageError(messageOf(error)))
		await orientSession(port, phone, turn)
	}
	const { orient: orients } = await controlSession(port)
	for (const [device, turn] of R.entries(orients)) if (!phone || device === phone) console.log(`${device}  ${turn}`)
}

const set = async (
	[spec, ...typed]: string[],
	{ devices, ...values }: { port: number; over: string; reset: boolean; devices: Devices },
) => {
	if (!spec) return usageError(`hwio set takes a feed, then settings: ${FEED} zoom=2x focus=2m, or --reset`)
	const [feed] = await parseFeeds([spec], devices)
	const ms = Number(values.over)
	if (!(ms >= 0)) return usageError(`--over takes milliseconds, 0 or more: ${values.over}`)
	const remembered = values.reset ? await controlSession(values.port) : undefined
	const before = remembered?.feeds.find((candidate) => feedSpec(candidate.feed) === (feed && feedSpec(feed)))
	const words = [...R.keys(before?.settings ?? {}).map((key) => `${key}=default`), ...typed]
	await Promise.try(() => parseSettings(words)).catch((error: unknown) => usageError(messageOf(error)))
	if (!feed) return
	const asked = { settings: words, ms, log: textLog }
	const { feeds } = await (words.length > 0 ? adjustSession(values.port, feed, asked) : controlSession(values.port))
	const own = feeds.find((candidate) => feedSpec(candidate.feed) === feedSpec(feed))
	for (const [key, value] of R.entries(own?.settings ?? {})) console.log(`${key}=${value}`)
}

const askObs = async ([request = '', json]: string[]) => {
	const data =
		json === undefined
			? undefined
			: await Promise.try((): unknown => JSON.parse(json)).catch(() => usageError(`not JSON: ${json}`))
	console.log(JSON.stringify(await obsRequest(request, data), undefined, 2))
}

const obs = async (setup: UpSetup) => {
	const port = Number(setup.options.port)
	if (await sessionRunning(port)) return offerFeeds(port, stopSignal(), textLog)
	return up([], setup, (signal, log) => offerFeeds(port, signal, log))
}

const completions = ([shell]: string[]) => {
	if (shell !== 'zsh') return usageError(`completions for which shell? one of: ${SHELLS.join(', ')}`)
	process.stdout.write(ZSH_COMPLETION)
}

/** `hwio config`: the session's and each device's options as `hwio up` would resolve them. */
const config = async (
	names: string[],
	values: { path: string; config: ConfigFile; flags: Partial<UpOptions>; json: boolean },
) => {
	const report = await Promise.try(() =>
		configReport({
			path: values.path,
			config: values.config,
			flags: values.flags,
			...(names.length > 0 && { devices: names.map(deviceOf) }),
		}),
	).catch((error: unknown) => usageError(messageOf(error)))
	console.log(values.json ? JSON.stringify(report, undefined, 2) : formatConfig(report))
}

/**
 * Every command but help and the schema. The ones that take no `hwio up` option run first, so a broken config file
 * can't stop them; the rest resolve options from the flags typed (checked like the file's values), the file and defaults.
 */
const run = async (
	command: Command,
	rest: string[],
	values: Partial<UpOptions> & {
		json: boolean
		mute: boolean
		clock: boolean
		photo: boolean
		format: string
		timeout: string
		over: string
		reset: boolean
	},
	reach: () => void,
) => {
	if (command === 'status') return status(rest, values, reach)
	if (command === 'obs' && rest.length > 0) return askObs(rest)
	if (command === 'completions') return void completions(rest)
	const typed = R.pickBy(R.pick(values, R.keys(UP_OPTIONS)), R.isDefined)
	const flags = await Promise.try(() => checkFlags(typed)).catch((error: unknown) => usageError(messageOf(error)))
	await Promise.try(() => checkReadings(flags, command, rest)).catch((error: unknown) => usageError(messageOf(error)))
	const path = configPath()
	const file = loadConfig(path)
	const options = resolveOptions(file, flags)
	const optionsOf: UpSetup['optionsOf'] = (device, held) => resolveOptions(file, flags, device, held)
	const devices = openDevices(file, options.resolve, reach)
	if (command === 'up' || command === 'obs') {
		const setup = { options, optionsOf, rules: file.rules, devices, chains: failoverChains(file) }
		return command === 'up' ? up(rest, setup) : obs(setup)
	}
	const port = Number(options.port)
	if (command === 'on' || command === 'off') return switchFeeds(command, rest, { port, json: values.json, devices })
	if (command === 'ls') return void console.log(sessionText(await controlSession(port), values.json))
	if (command === 'watch') return watchEvents(port, values.json)
	if (command === 'cat' || command === 'url' || command === 'snap')
		return pipeFeed(command, rest, { optionsOf, devices }, values)
	if (command === 'time') return time(options.time, values.json)
	if (command === 'rules') {
		const asked = rest.length > 0 ? rest.map(deviceOf) : (await everyDevice(devices, warn)).map(({ serial }) => serial)
		return checkRules(asked, file, { open: devices, time: options.time, json: values.json })
	}
	if (command === 'orient') return orient(rest, port)
	if (command === 'set') return set(rest, { port, over: values.over, reset: values.reset, devices })
	return config(rest, { path, config: file, flags, json: values.json })
}

async function main() {
	const [first, second, ...words] = process.argv.slice(2)
	if (first === 'complete' && second === '--') return completeWords(words)
	const { values, positionals } = await Promise.try(() =>
		parseArgs({
			allowPositionals: true,
			options: {
				help: { type: 'boolean', short: 'h' },
				json: { type: 'boolean', default: false },
				...R.mapValues(SET_SWITCHES, () => ({ type: 'boolean' as const, default: false })),
				mute: { type: 'boolean', default: false },
				clock: { type: 'boolean', default: false },
				schema: { type: 'boolean', default: false },
				// No defaults: an option left out falls to the config file, then to its default (`resolveOptions`).
				...R.mapValues(UP_OPTIONS, () => ({ type: 'string' as const })),
				...SNAP_OPTIONS,
				...R.mapValues(SET_OPTIONS, ({ default: value }) => ({ type: 'string' as const, default: value })),
			},
		}),
	).catch((error: unknown) => usageError(messageOf(error)))
	const [command, ...rest] = positionals
	if (values.help || !command) return void console.log(USAGE)
	if (!isCommand(command)) return usageError(`unknown command: ${command}`)
	if (command === 'config' && values.schema) return void console.log(JSON.stringify(configSchema(), undefined, 2))

	return releasing((reach) => run(command, rest, values, reach))
}

runCLI(main)
