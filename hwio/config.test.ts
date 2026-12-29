import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as R from 'remeda'
import {
	BUILT_IN_PRESETS,
	checkFlags,
	configPath,
	configReport,
	configSchema,
	failoverChains,
	formatConfig,
	loadConfig,
	resolveOptions,
	type ConfigFile,
} from './config'
import { AUTO, parseStreamOptions, PHONE_OPTIONS, PRESET_OPTIONS, SERVER, UP_OPTIONS } from './core'

const dir = mkdtempSync(join(tmpdir(), 'hwio-config-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let files = 0
/** `contents` written to a fresh temp config file, then loaded. */
const load = (contents: unknown) => {
	const path = join(dir, `config-${(files += 1)}.json`)
	writeFileSync(path, typeof contents === 'string' ? contents : JSON.stringify(contents))
	return () => loadConfig(path)
}
/** The arguments `phone`'s camera server would start with under `config`. */
const serverArgs = (config: ConfigFile, phone: string) =>
	SERVER.streamArgs('0123abcd', parseStreamOptions(resolveOptions(config, {}, phone), AUTO), ['back'])
/** `hwio config`'s first line for a file at `path`, with home at /a/b. */
const pathLine = (path: string) => formatConfig(configReport({ path, config: {}, flags: {} }), '/a/b').split('\n', 1)[0]
const defaults = R.mapValues(UP_OPTIONS, ({ default: value }) => value)

describe('configPath', () => {
	test('HWIO_CONFIG wins', () => expect(configPath({ HWIO_CONFIG: '/x/c.json' })).toBe('/x/c.json'))
	test('else ~/.config/hwio/config.json', () => expect(configPath({})).toEndWith('/.config/hwio/config.json'))
	test('an empty HWIO_CONFIG is unset, not the path ""', () =>
		expect(configPath({ HWIO_CONFIG: '' })).toEndWith('/.config/hwio/config.json'))
})

describe('loadConfig', () => {
	test('a missing file is no settings', () => expect(loadConfig(join(dir, 'absent.json'))).toEqual({}))
	test('top level, phones and $schema load', () => {
		const file = { $schema: './schema.json', port: '4947', devices: { 'desk-phone': { relay: 'off', fps: '30' } } }
		expect(load(file)()).toEqual(file)
	})
	test('an unknown top-level key names itself and the choices', () =>
		expect(load({ fsp: '30' })).toThrow(
			/unknown key "fsp": expected one of \$schema, size, fps, .*log-format, .*devices, presets/,
		))
	test("an unknown phone key names itself and a phone's choices", () =>
		expect(load({ devices: { 'my-phone': { fsp: '30' } } })).toThrow(
			`unknown key "devices.my-phone.fsp": expected one of ${PHONE_OPTIONS.join(', ')}, command`,
		))
	test('a session-wide option under a phone is refused', () =>
		expect(load({ devices: { 'my-phone': { port: '1' } } })).toThrow('unknown key "devices.my-phone.port"'))
	test('a closed option names its choices', () =>
		expect(load({ devices: { p: { relay: 'gpu' } } })).toThrow('"devices.p.relay": expected one of auto, on, off'))
	test("an open option names its grammar and the value it got, once: the flag's own", () => {
		expect(load({ fps: 'fast' })).toThrow(
			'"fps": expected a whole number, auto or max, or a range auto is held within (e.g. 30..60, 30.. or ..15) (got "fast")',
		)
		expect(load({ devices: { p: { size: '720p' } } })).toThrow(
			'"devices.p.size": expected WxH (e.g. 1280x720), auto or max, or a range auto is held within',
		)
		expect(load({ bitrate: '0..' })).toThrow('"bitrate": expected bits/s above 0 (e.g. 8M or 2500k), auto or max')
	})
	test('an empty option is one refusal, not two', () => {
		const message = (() => {
			try {
				load({ fps: '' })()
			} catch (error) {
				return error instanceof Error ? error.message : ''
			}
			return ''
		})()
		expect(message.split('\n').filter((line) => line.startsWith('"fps"'))).toEqual([
			'"fps": expected a whole number, auto or max, or a range auto is held within (e.g. 30..60, 30.. or ..15) (got "")',
		])
	})
	test('a failover of the wrong type says what belongs there', () => {
		expect(load({ failover: [] })).toThrow('"failover": expected an object of feed -> its backup feeds')
		expect(load({ failover: { a: 'b' } })).toThrow('"failover.a": expected a list of backup feeds')
		expect(load({ failover: { a: [1] } })).toThrow('"failover.a.0": expected a string, a feed as')
	})
	test('a nested list of the wrong type is named by its key', () =>
		expect(load({ presets: { x: [] } })).toThrow('"presets.x": expected an object of option -> value'))
	test('a number asks for the string the flag takes', () =>
		expect(load({ devices: { p: { fps: 30 } } })).toThrow('"devices.p.fps": expected a string'))
	test('every refusal names the file and the repair', () => {
		const path = join(dir, 'bad.json')
		writeFileSync(path, '{"fsp": "30"}')
		expect(() => loadConfig(path)).toThrow(`bad config ${path}:`)
		expect(() => loadConfig(path)).toThrow(`fix it in ${path}, or move it aside`)
	})
	test('not JSON is refused, naming the file', () => expect(load('{fps: 30')).toThrow(/^bad config .*: not JSON/))
	test('an unreadable path is refused, naming the file and the repair', () =>
		expect(() => loadConfig(dir)).toThrow(
			new RegExp(`^can't read config ${dir}: .* — fix it in ${dir}, or move it aside`),
		))
	test('phones of the wrong type says what belongs there', () =>
		expect(load({ devices: [] })).toThrow('"devices": expected an object of device name -> options'))
	test('a phone entry of the wrong type names its options', () =>
		expect(load({ devices: { p: 'x' } })).toThrow(
			`"devices.p": expected an object of option -> value (${PHONE_OPTIONS.join(', ')}, command)`,
		))
	test('a top level of the wrong type is called the file', () =>
		expect(load([])).toThrow('the file: expected an object of option -> value'))
})

describe('checkFlags', () => {
	test('valid flags pass through', () =>
		expect(checkFlags({ fps: '24', relay: 'off' })).toEqual({ fps: '24', relay: 'off' }))
	test("a closed flag refuses in its parser's words, naming its choices", () =>
		expect(() => checkFlags({ relay: 'bogus' })).toThrow('bad --relay "bogus": expected one of auto, on, off'))
	test('an open flag refuses with its grammar', () =>
		expect(() => checkFlags({ fps: 'abc' })).toThrow('bad --fps "abc": expected a whole number, auto or max'))
	test('an empty flag is one line, not two', () =>
		expect(() => checkFlags({ fps: '' })).toThrow(/^bad --fps "": expected [^\n]+\)$/))
	test('a floor names its grammar', () =>
		expect(() => checkFlags({ size: '720p..' })).toThrow('bad --size "720p..": expected WxH (e.g. 1280x720)'))
	test('a log format refuses by its choices', () =>
		expect(() => checkFlags({ 'log-format': 'xml' })).toThrow('bad --log-format "xml": expected one of text, json'))
	test('a port stays within what a computer has', () => {
		expect(checkFlags({ port: '65535' })).toEqual({ port: '65535' })
		for (const port of ['0', '65536', 'http']) expect(() => checkFlags({ port })).toThrow('expected a port, 1 to 65535')
	})
	test('each bad flag is its own line', () =>
		expect(() => checkFlags({ fps: 'abc', relay: 'maybe' })).toThrow(
			'bad --fps "abc": expected a whole number, auto or max, or a range auto is held within (e.g. 30..60, 30.. or ..15)\nbad --relay "maybe": expected one of auto, on, off',
		))
})

describe('resolveOptions', () => {
	const config = { fps: '60', relay: 'on', devices: { 'desk-phone': { relay: 'off', fps: '30' } } }
	test('no file, no flags: the defaults', () => expect(resolveOptions({}, {})).toEqual(defaults))
	test('flag > phone entry > top level > default', () => {
		expect(resolveOptions(config, {}, 'desk-phone')).toMatchObject({ fps: '30', relay: 'off', size: 'auto' })
		expect(resolveOptions(config, {}, 'spare-phone')).toMatchObject({ fps: '60', relay: 'on' })
		expect(resolveOptions(config, { fps: '24' }, 'desk-phone')).toMatchObject({ fps: '24', relay: 'off' })
	})
	test('a phone entry stays out of the session-wide options', () =>
		expect(resolveOptions(config, {})).toMatchObject({ fps: '60', relay: 'on' }))
	test("each phone's server starts with its own options", () => {
		expect(serverArgs(config, 'desk-phone')).toContain('fps=30')
		expect(serverArgs(config, 'desk-phone')).toContain('relay=off')
		expect(serverArgs(config, 'spare-phone')).toContain('fps=60')
		expect(serverArgs(config, 'spare-phone')).toContain('relay=on')
	})
})

describe('presets', () => {
	test('the built-ins are knobs only, each one a phone option', () => {
		for (const preset of Object.values(BUILT_IN_PRESETS))
			for (const name of R.keys(preset)) expect(PRESET_OPTIONS).toContain(name)
		expect(R.keys(BUILT_IN_PRESETS)).toEqual(['streamer', 'security', 'timelapse', 'multicam'])
	})
	test('a preset sits below the options beside it, flag > phone > phone preset > top > top preset > default', () => {
		const config: ConfigFile = {
			preset: 'multicam',
			fps: '45',
			bitrate: '8M',
			devices: { a: { preset: 'streamer', fps: '24..' }, b: { preset: 'security' } },
		}
		// Top-level preset gives prefer sync, the top level's own fps and bitrate stay.
		expect(resolveOptions(config, {})).toMatchObject({ prefer: 'sync', fps: '45', bitrate: '8M' })
		// The phone's preset overrides the top level's; its own key overrides the preset's.
		expect(resolveOptions(config, {}, 'a')).toMatchObject({ prefer: 'quality', fps: '24..', bitrate: '8M' })
		expect(resolveOptions(config, {}, 'b')).toMatchObject({ prefer: 'durable', fps: '..15', bitrate: '..2M' })
		// A flag, and the preset it names, beat the file's.
		expect(resolveOptions(config, { fps: '10' }, 'b')).toMatchObject({ fps: '10', bitrate: '..2M' })
		expect(resolveOptions(config, { preset: 'timelapse' }, 'a')).toMatchObject({
			prefer: 'quality',
			size: 'max',
			fps: '..15',
		})
	})
	test('a preset of the file replaces the built-in of its name whole', () =>
		expect(resolveOptions({ presets: { streamer: { fps: '60' } }, preset: 'streamer' }, {})).toMatchObject({
			fps: '60',
			prefer: 'durable',
		}))
	test('an unknown preset names the ones there are, at load and at flags', () => {
		expect(load({ devices: { p: { preset: 'gamer' } } })).toThrow(
			'unknown preset "gamer": expected one of streamer, security',
		)
		expect(() => resolveOptions({}, { preset: 'gamer' })).toThrow('unknown preset "gamer"')
	})
	test('a preset names no other preset and takes only phone options', () => {
		expect(load({ presets: { x: { preset: 'streamer' } } })).toThrow('unknown key "presets.x.preset"')
		expect(load({ presets: { x: { port: '1' } } })).toThrow('unknown key "presets.x.port"')
	})
	test('a floor above the value it floors refuses at load, naming the phone', () =>
		expect(load({ devices: { a: { fps: '60..30' } } })).toThrow(
			'device a: bad --fps "60..30": its floor 60 is above its ceiling 30',
		))
	test('hwio config refuses a flag floor above the value it floors', () =>
		expect(() => configReport({ path: 'p', config: {}, flags: { bitrate: '8M..2M' }, devices: ['a'] })).toThrow(
			'its floor 8M is above its ceiling 2M',
		))
	test("a flag's value replaces a preset's floor whole: the explicit ask wins", () =>
		expect(resolveOptions({ devices: { a: { preset: 'streamer' } } }, { fps: '15' }, 'a')).toMatchObject({ fps: '15' }))
	test('every built-in resolves to options the engine accepts', () => {
		for (const name of R.keys(BUILT_IN_PRESETS))
			expect(() => parseStreamOptions(resolveOptions({}, { preset: name }), AUTO)).not.toThrow()
	})
	test('no preset, no change: the defaults steer nothing', () =>
		expect(parseStreamOptions(resolveOptions({}, {}), AUTO)).toMatchObject({
			width: 1920,
			height: 1080,
			fps: 60,
			bitrate: 0,
			steer: { prefer: 'durable', floors: {}, ceilings: {} },
		}))
})

describe('configReport', () => {
	const config = { devices: { 'desk-phone': { relay: 'off', fps: '30' } } }
	test('lists every phone the file names, else the ones asked for', () => {
		expect(R.keys(configReport({ path: 'c.json', config, flags: {} }).devices)).toEqual(['desk-phone'])
		expect(R.keys(configReport({ path: 'c.json', config, flags: {}, devices: ['my-phone'] }).devices)).toEqual([
			'my-phone',
		])
	})
	test('prints one line per phone, its server options resolved', () =>
		expect(formatConfig(configReport({ path: '/c.json', config, flags: { bitrate: '8M' } }))).toBe(
			[
				'/c.json',
				`every device  ${R.entries({ ...defaults, bitrate: '8M' })
					.map(([key, value]) => `${key}=${value}`)
					.join(' ')}`,
				`desk-phone    ${R.entries({ ...R.pick(defaults, PHONE_OPTIONS), bitrate: '8M', fps: '30', relay: 'off' })
					.map(([key, value]) => `${key}=${value}`)
					.join(' ')}`,
			].join('\n'),
		))
	test('a path inside home prints as ~/…', () => expect(pathLine('/a/b/c.json')).toBe('~/c.json'))
	test('a path that only shares home as a text prefix prints whole', () =>
		expect(pathLine('/a/bx/c.json')).toBe('/a/bx/c.json'))
})

describe('configSchema', () => {
	const schema = configSchema()
	test('every option is a top-level key, with its help and default', () => {
		for (const [name, option] of R.entries(UP_OPTIONS))
			expect(schema.properties?.[name]).toMatchObject({ description: option.help, default: option.default })
	})
	test('phones take only the server options, closed to anything else', () =>
		expect(schema.properties?.devices).toMatchObject({
			additionalProperties: {
				additionalProperties: false,
				properties: R.fromKeys(PHONE_OPTIONS, () => ({ type: 'string' })),
			},
		}))
	const patternOf = (name: string) => {
		const property = schema.properties?.[name]
		return new RegExp(typeof property === 'object' && typeof property.pattern === 'string' ? property.pattern : '$^')
	}
	test('size, fps and bitrate carry their grammar, so an editor flags an fps of abc', () => {
		for (const name of ['size', 'fps', 'bitrate'] as const) {
			expect(patternOf(name).test('abc')).toBe(false)
			expect(patternOf(name).test(UP_OPTIONS[name].default)).toBe(true)
		}
		expect(patternOf('fps').test('30')).toBe(true)
		expect(patternOf('fps').test('30..')).toBe(true)
	})
	test('a closed option is an enum for completion', () =>
		expect(schema.properties?.relay).toMatchObject({ enum: ['auto', 'on', 'off'] }))
})

describe('failover', () => {
	const chains = { 'my-phone:wide': ['desk-phone:wide', 'spare-phone'] }
	test('opt-in: no key, no chains', () => expect(failoverChains(load({})())).toEqual(new Map()))
	test('chains load as feeds keyed by the feed name, a bare phone being its back camera', () =>
		expect(failoverChains(load({ failover: chains })())).toEqual(
			new Map([
				[
					'my-phone wide',
					[
						{ phone: 'desk-phone', stream: 'wide' },
						{ phone: 'spare-phone', stream: 'back' },
					],
				],
			]),
		))
	test('a failover key never reaches the options a session resolves', () =>
		expect(resolveOptions(load({ failover: chains })(), {})).toEqual(defaults))
	test('a bad feed names the key and the repair', () =>
		expect(load({ failover: { 'my-phone:wide': ['desk-phone:'] } })).toThrow(/failover\.my-phone:wide\.0.*bad feed/s))
	test('audio has no backup and is none', () => {
		expect(load({ failover: { 'my-phone:mic': ['desk-phone:wide'] } })).toThrow(/is audio/)
		expect(load({ failover: { 'my-phone:wide': ['desk-phone:mic'] } })).toThrow(/is audio/)
	})
	test('a feed is not its own backup, however it is spelled', () =>
		expect(load({ failover: { 'my-phone': ['my-phone:back'] } })).toThrow(/its own backup/))
	test('a backup with a chain of its own is refused naming it and the repair', () =>
		expect(load({ failover: { 'my-phone:wide': ['desk-phone:wide'], 'desk-phone:wide': ['spare:wide'] } })).toThrow(
			/failover\.my-phone:wide\.0.*"desk-phone:wide" has its own failover chain.*list its backups under "my-phone:wide"/s,
		))
	test('a backup of its own needs no chain', () =>
		expect(failoverChains(load({ failover: { 'my-phone:wide': ['desk-phone:wide'] } })()).size).toBe(1))
	test('an empty chain is refused', () => expect(load({ failover: { 'my-phone:wide': [] } })).toThrow(/failover/))
	test('the schema lists failover at the top level', () => expect(configSchema().properties?.failover).toBeDefined())
})
