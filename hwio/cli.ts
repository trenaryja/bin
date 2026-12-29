#!/usr/bin/env bun
import { runCLI } from '@/lib'
import { messageOf } from '@trenaryja/config'
import { parseArgs } from 'node:util'
import * as R from 'remeda'
import { adb$, connectedPhones, fleetNames, releaseAdb } from './adb'
import { listCameras } from './android'
import { listSources } from './computer'
import { COMPUTER } from './computerName'
import {
	checkFlags,
	type ConfigFile,
	configPath,
	configReport,
	configSchema,
	failoverChains,
	formatConfig,
	loadConfig,
	resolveOptions,
} from './config'
import { adjustSession, controlSession, orientSession, serveControl, urlFromSession } from './control'
import { CONTROLS, parseSettings, RAW_HELP, SET_OPTIONS, SET_SWITCHES } from './controls'
import {
	type Command,
	complete,
	COMPUTER_STREAMS,
	DECODERS,
	deviceOf,
	type Feed,
	FEED_COMMANDS,
	feedSpec,
	formatStatus,
	isCommand,
	LOCAL,
	parseFeed,
	parseOrient,
	parseStreamOptions,
	PHONE_OPTIONS,
	type PhoneStatus,
	SHELLS,
	SNAP_OPTIONS,
	STREAM_NAMES,
	uniqueFeeds,
	UP_OPTIONS,
	type UpOptions,
	ZSH_COMPLETION,
} from './core'
import { formatLog, type Log, LOG_FORMATS } from './log'
import { runMenu } from './menu'
import { obsCanvas, obsLauncher, obsRequest, obsRunning, withObs } from './obs'
import { becomeApp } from './ownApp'
import { catFeed, snapFeed, watchEvents } from './pipes'
import { startSession } from './session'
import { formatSession, type SessionStatus } from './status'
import { installHint } from './tools'

const flagHelp = (options: Record<string, { default: string; help: string }>) =>
	R.entries(options)
		.map(
			([name, { default: value, help }]) =>
				`  --${name.padEnd(8)} ${help}\n             (default: ${value}${PHONE_OPTIONS.some((option) => option === name) ? '; per phone in the config file' : ''})`,
		)
		.join('\n')

const FEED = '<device>[:<stream>]'

const USAGE = `Usage: hwio up [${FEED}...] [options]
       hwio on ${FEED}... [--scene <name>]
       hwio off [${FEED}...] [--scene <name>]
       hwio ls [--json] [--scene <name>]
       hwio watch [--json] [--scene <name>]
       hwio cat ${FEED} [--mute] [options] | <player>
       hwio url ${FEED} [--mute] [--scene <name>]
       hwio snap ${FEED} [options] > frame.jpg
       hwio orient <phone> [auto|follow|portrait|landscape|0|90|180|270] [--scene <name>]
       hwio set ${FEED} [<setting>=<value>...] [--over <ms>] [--scene <name>]
       hwio status [--json]
       hwio config [<phone>...] [--json] [--schema] [options]
       hwio obs [<Request> [<json>]]
       hwio completions zsh

up      Streams feeds into one OBS scene, no phone app and no window, until Ctrl+C (or q). A feed is
        one thing a device streams. A phone: ${STREAM_NAMES.join(', ')} (screen-audio is what it plays,
        Android 12+; its speaker goes quiet meanwhile), or a lens (ultrawide, tele, front-wide…); named by its
        adb serial, ip:port, or a name --resolve knows; back unless named. This computer, by its name or \`${LOCAL}\`:
        ${COMPUTER_STREAMS.join(', ')} (the system's default camera and mic, the main screen), or another by name;
        camera unless named. \`hwio status\` lists every device's.
        Feeds go on and off at any time while the rest keep streaming: on a TTY with a menu of every fleet
        phone, anywhere with \`hwio on|off\`. A feed that drops (phone asleep, rebooting, off Wi-Fi) keeps
        retrying until it's back or turned off.
        No feeds and no TTY -> starts empty, waiting for \`hwio on\`. OBS starts in the background if
        needed; Start Virtual Camera in OBS (or \`hwio obs StartVirtualCam\`) to use the scene as a webcam.
on      Turns feeds on in the running \`hwio up\`; answers once they're live or failing.
off     Turns feeds off (none named: all); each keeps its OBS source, hidden, for when it's back on.
        on|off - reads feeds from stdin, e.g. \`echo my-phone:mic | hwio on -\`.
ls      The running session's feeds and their state. --json for scripts.
watch   The running session's feeds and phone health as they change, from the current state on, until
        Ctrl+C. --json prints one JSON object per line (NDJSON), for jq or alerts.
cat     A feed as MPEG-TS on stdout, playable from its first byte, until the reader closes or Ctrl+C:
        \`| ffplay -\`, \`| iina --stdin\`, \`> door.ts\`, \`| ffmpeg -i - -c copy -f segment …\`. A camera
        carries its phone's mic in sync, a screen its screen-audio (--mute: picture only). Shares the running
        \`hwio up\`'s stream (OBS keeps its view; an off feed streams just for the pipe), else runs one of its
        own with no OBS (auto = 1080p60). It survives phone restarts, resuming at the next keyframe.
url     The address the running \`hwio up\` serves a feed at, as cat gives it, for players that open URLs:
        \`iina "$(hwio url spare-phone)"\`, VLC, an OBS Media Source.
snap    One frame of a camera or screen feed on stdout, decoded by ffmpeg; same sources as cat.
orient  Points a phone's cameras another way in the running \`hwio up\`, live (~1.5 s gap, the mic
        untouched); no value prints each phone's. See --orient. The menu's r key cycles it.
set     Changes a camera feed's picture in the running \`hwio up\`, live, kept across restarts:
        \`hwio set my-phone zoom=2x focus=2m --over 3000\`. Every lens of that camera follows; the phone refuses
        what the camera can't do and clamps what it can only partly do, logging why. No settings: prints the
        feed's. A setting at its reset value (auto, off, 0) is forgotten.
status  This computer's cameras, mics and screens; connected phones, their lenses with zoom, and whether
        back + front stream at once. --json adds labels, ids, sizes, frame rates and focal lengths.
config  The options each phone runs with: the flag typed, else the phone's entry in the config file, else
        the file's top level, else the default. Phones named, else every phone the file names. --schema
        prints the file's JSON Schema: save it beside the file and set "$schema" to it for editor completion.
obs     Sends any obs-websocket v5 request and prints the JSON reply. No request -> list them all.
        e.g. hwio obs SetCurrentProgramScene '{"sceneName":"hwio"}'
completions  Prints the shell hook that tab-completes commands, flags and fleet phone names (from
        --resolve's --list); add \`eval "$(hwio completions zsh)"\` to ~/.zshrc after compinit.

Options (up, cat, snap, config; orient changes live with \`hwio orient\`; this computer's streams take size, fps,
bitrate and codec):
${flagHelp(UP_OPTIONS)}

adb: hwio runs its own adb server (tcp:localhost:5039, burst mode on), so another tool's \`adb kill-server\` can't drop
  feeds; $HWIO_ADB_SERVER_SOCKET moves it (adb's ADB_SERVER_SOCKET form), \`shared\` uses adb's own. The last hwio to exit stops it.

Config file ($HWIO_CONFIG, else ~/.config/hwio/config.json; missing = defaults): any option above as a key, plus
  "phones": { "<phone>": { ${PHONE_OPTIONS.map((name) => `"${name}"`).join(', ')} } } for one phone's own, by
  the name its feeds use; values are strings, as the flags take them. A flag overrides the file.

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
/** A pipe verb's log: people read its stderr while its stdout carries the stream. */
const textLog: Log = (msg, fields) => warn(formatLog('text', msg, fields))

/** A mistyped word gets the synopsis, not every page of help. */
const usageError = (message: string) => {
	console.error(
		`error: ${message}\n\n${USAGE.split('\n\n', 1)[0]}\n\n\`hwio --help\` explains each command, option and setting.`,
	)
	process.exit(2)
}

/** For a command that opens this computer's cameras, mics or screens: `becomeApp`, else on as whatever app started it. */
const askAsHwio = (log: Log) => {
	try {
		becomeApp()
	} catch (error) {
		log(`macOS asks for its cameras, mics and screens under the app hwio runs in, not hwio: ${messageOf(error)}`, {
			level: 'warning',
		})
	}
}

/** Whether `feeds` need no phone: none may yet, on a menu. */
const allLocal = (feeds: readonly Feed[]) => feeds.length > 0 && feeds.every(({ phone }) => phone === COMPUTER)

/** Burst mode lets adb keep many packets in flight over Wi-Fi rather than one per round trip; without it a Pixel 5a at 16 Mbit/s managed 19 fps, not 60 (measured). */
const warnNoBurst = async (feeds: readonly Feed[], log: Log) => {
	if (allLocal(feeds) || !Bun.which('adb')) return
	const features = await adb$`adb host-features`.nothrow().quiet()
	if (!features.text().includes('delayed_ack'))
		log(
			'adb is running without burst mode, which caps Wi-Fi streams well below 60 fps: `adb kill-server && ADB_BURST_MODE=1 adb start-server` (set ADB_BURST_MODE=1 in your shell profile to keep it)',
			{ level: 'warning' },
		)
}

/** The menu's rows: the fleet by name; only without one, whatever adb has connected (a fleet phone's serial would be a second row for it). */
const menuPhones = async (resolve: string) => {
	const fleet = await fleetNames(resolve)
	return fleet.length > 0 ? fleet : (await connectedPhones()).map(({ serial }) => serial)
}

const stdinWords = async () => (await Bun.stdin.text()).split(/\s+/).filter(Boolean)

const parseFeeds = (specs: string[]) =>
	Promise.try(() => uniqueFeeds(specs.map(parseFeed))).catch((error: unknown) => usageError(messageOf(error)))

/** `hwio up`: `options` the session's, `phoneOptions` one phone's (config `phones`, under the flags typed). */
const up = async (
	specs: string[],
	options: UpOptions,
	phoneOptions: (phone: string) => UpOptions,
	failover: ReturnType<typeof failoverChains>,
) => {
	const feeds = await parseFeeds(specs)
	// Flags and config were checked against the choices (`checkFlags`, `loadConfig`).
	const format = LOG_FORMATS.find((name) => name === options['log-format']) ?? UP_OPTIONS['log-format'].default
	let print = warn
	const log: Log = (msg, fields) => print(formatLog(format, msg, fields))
	askAsHwio(log)
	const warnObs = (line: string) => log(line, { level: 'warning' })
	const link = { open: obsLauncher(warnObs), running: obsRunning }
	const canvas = await withObs(obsCanvas, warnObs, link.open)
	await Promise.try(() => parseStreamOptions(options, canvas)).catch((error: unknown) => usageError(messageOf(error)))
	await warnNoBurst(feeds, log)
	const session = startSession({
		obs: {
			scene: options.scene,
			canvas,
			labels: options.labels === 'on',
			decode: DECODERS.find((name) => name === options.decode) ?? UP_OPTIONS.decode.default,
			link,
		},
		resolve: options.resolve,
		options: (phone) => parseStreamOptions(phoneOptions(phone), canvas),
		failover,
		log,
	})
	const control = await serveControl(options.scene, session)
	try {
		const tty = process.stdin.isTTY && process.stderr.isTTY
		const menu = tty ? runMenu(await menuPhones(options.resolve), session) : undefined
		if (menu) print = menu.log
		else
			log(
				`Streaming into OBS scene "${options.scene}". \`hwio on|off ${FEED}\` changes feeds, \`hwio ls\` shows them; Ctrl+C stops.`,
			)
		const stopped = new Promise<void>((resolve) => {
			// SIGHUP: the terminal closed. Each still cleans up: phone servers off, OBS sources gone.
			for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, resolve)
		})
		if (feeds.length > 0) void session.set(feeds, true)
		await Promise.race([stopped, ...(menu ? [menu.done] : [])])
		print = warn
	} finally {
		await control.stop()
		log('stopping…')
		await session.close()
		await releaseAdb()
	}
}

const printSession = (session: SessionStatus, json: boolean) =>
	console.log(json ? JSON.stringify(session, undefined, 2) : formatSession(session))

const computerStatus = async (): Promise<PhoneStatus> => {
	const computer = { serial: COMPUTER, model: '' }
	return listSources()
		.then((streams) => ({ ...computer, streams: streams.map(R.pick(['name', 'label', 'id'])) }))
		.catch((error: unknown) => ({ ...computer, error: messageOf(error) }))
}

const status = async (json: boolean) => {
	if (!Bun.which('adb')) warn(`no phone is listed: ${installHint('adb')}`)
	const connected = await connectedPhones()
	const phones = await Promise.all([
		computerStatus(),
		...connected.map(async (phone): Promise<PhoneStatus> =>
			listCameras(phone.serial)
				.then((cameras) => ({ ...phone, cameras }))
				.catch((error: unknown) => ({ ...phone, error: messageOf(error) })),
		),
	])
	console.log(json ? JSON.stringify(phones, undefined, 2) : formatStatus(phones))
}

const completeWords = async (words: string[]) => {
	const flag = words.indexOf('--resolve')
	// A broken config file must not break Tab: it refuses once the command runs.
	const config = await Promise.try(() => loadConfig(configPath())).catch((): ConfigFile => ({}))
	const resolve = (flag === -1 ? undefined : words[flag + 1]) ?? resolveOptions(config, {}).resolve
	const [command] = words
	const takesPhones = isCommand(command) && (command === 'orient' || FEED_COMMANDS.has(command))
	const phones = takesPhones ? await fleetNames(resolve) : []
	for (const candidate of complete(words, phones)) console.log(candidate)
}

const switchFeeds = async (command: 'on' | 'off', words: string[], values: { scene: string; json: boolean }) => {
	const specs = words.includes('-') ? [...words.filter((word) => word !== '-'), ...(await stdinWords())] : words
	if (command === 'on' && specs.length === 0) return usageError(`hwio on needs feeds: ${FEED}...`)
	const feeds = await parseFeeds(specs)
	const to = command === 'on'
	printSession(await controlSession(values.scene, { feeds: feeds.map(feedSpec), to }), values.json)
}

const pipeFeed = async (
	command: 'cat' | 'url' | 'snap',
	words: string[],
	{
		phoneOptions,
		...values
	}: { phoneOptions: (phone: string) => UpOptions; format: string; timeout: string; mute: boolean },
) => {
	const [feed, ...extra] = words.length === 1 ? await parseFeeds(words) : []
	if (!feed || extra.length > 0) return usageError(`hwio ${command} takes one feed: ${FEED}`)
	const options = { ...phoneOptions(feed.phone), ...values }
	if (command === 'url') return void console.log(await urlFromSession(options.scene, feedSpec(feed), !options.mute))
	if (feed.phone === COMPUTER) askAsHwio(textLog)
	await warnNoBurst([feed], textLog)
	return command === 'cat' ? catFeed(feed, options, textLog) : snapFeed(feed, options, textLog)
}

const orient = async ([name, value, ...extra]: string[], scene: string) => {
	if (extra.length > 0) return usageError('hwio orient takes a phone and an orientation')
	const phone = name && deviceOf(name)
	if (phone && value) {
		const turn = await Promise.try(() => parseOrient(value)).catch((error: unknown) => usageError(messageOf(error)))
		await orientSession(scene, phone, turn)
	}
	const { orient: orients } = await controlSession(scene)
	for (const [device, turn] of R.entries(orients)) if (!phone || device === phone) console.log(`${device}  ${turn}`)
}

const set = async ([spec, ...typed]: string[], values: { scene: string; over: string; reset: boolean }) => {
	if (!spec) return usageError(`hwio set takes a feed, then settings: ${FEED} zoom=2x focus=2m, or --reset`)
	const [feed] = await parseFeeds([spec])
	const ms = Number(values.over)
	if (!(ms >= 0)) return usageError(`--over takes milliseconds, 0 or more: ${values.over}`)
	const remembered = values.reset ? await controlSession(values.scene) : undefined
	const before = remembered?.feeds.find((candidate) => feedSpec(candidate.feed) === (feed && feedSpec(feed)))
	const words = [...R.keys(before?.settings ?? {}).map((key) => `${key}=default`), ...typed]
	await Promise.try(() => parseSettings(words)).catch((error: unknown) => usageError(messageOf(error)))
	if (!feed) return
	const { feeds } =
		words.length > 0 ? await adjustSession(values.scene, feedSpec(feed), words, ms) : await controlSession(values.scene)
	const own = feeds.find((candidate) => feedSpec(candidate.feed) === feedSpec(feed))
	for (const [key, value] of R.entries(own?.settings ?? {})) console.log(`${key}=${value}`)
}

const obs = async ([request, json]: string[]) => {
	const data =
		json === undefined
			? undefined
			: await Promise.try((): unknown => JSON.parse(json)).catch(() => usageError(`not JSON: ${json}`))
	console.log(JSON.stringify(await obsRequest(request, data, warn), undefined, 2))
}

const completions = ([shell]: string[]) => {
	if (shell !== 'zsh') return usageError(`completions for which shell? one of: ${SHELLS.join(', ')}`)
	process.stdout.write(ZSH_COMPLETION)
}

/** `hwio config`: the session's and each phone's options as `hwio up` would resolve them. */
const config = async (
	phones: string[],
	values: { path: string; config: ConfigFile; flags: Partial<UpOptions>; json: boolean },
) => {
	const report = await Promise.try(() =>
		configReport({
			path: values.path,
			config: values.config,
			flags: values.flags,
			...(phones.length > 0 && { phones: phones.map(deviceOf) }),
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
		format: string
		timeout: string
		over: string
		reset: boolean
	},
) => {
	if (command === 'status') return status(values.json)
	if (command === 'obs') return obs(rest)
	if (command === 'completions') return void completions(rest)
	const typed = R.pickBy(R.pick(values, R.keys(UP_OPTIONS)), R.isDefined)
	const flags = await Promise.try(() => checkFlags(typed)).catch((error: unknown) => usageError(messageOf(error)))
	const path = configPath()
	const file = loadConfig(path)
	const options = resolveOptions(file, flags)
	const phoneOptions = (phone: string) => resolveOptions(file, flags, phone)
	const { scene } = options
	if (command === 'up') return up(rest, options, phoneOptions, failoverChains(file))
	if (command === 'on' || command === 'off') return switchFeeds(command, rest, { scene, json: values.json })
	if (command === 'ls') return void printSession(await controlSession(scene), values.json)
	if (command === 'watch') return watchEvents(scene, values.json)
	if (command === 'cat' || command === 'url' || command === 'snap')
		return pipeFeed(command, rest, { ...values, phoneOptions })
	if (command === 'orient') return orient(rest, scene)
	if (command === 'set') return set(rest, { scene, over: values.over, reset: values.reset })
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
				schema: { type: 'boolean', default: false },
				// No defaults: an option left out falls to the config file, then to its default (`resolveOptions`).
				...R.mapValues(UP_OPTIONS, () => ({ type: 'string' as const })),
				...R.mapValues({ ...SNAP_OPTIONS, ...SET_OPTIONS }, ({ default: value }) => ({
					type: 'string' as const,
					default: value,
				})),
			},
		}),
	).catch((error: unknown) => usageError(messageOf(error)))
	const [command, ...rest] = positionals
	if (values.help || !command) return void console.log(USAGE)
	if (!isCommand(command)) return usageError(`unknown command: ${command}`)
	if (command === 'config' && values.schema) return void console.log(JSON.stringify(configSchema(), undefined, 2))

	return run(command, rest, values)
}

runCLI(main)
