import { dlopen, FFIType, ptr } from 'bun:ffi'
import {
	constants,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import * as R from 'remeda'

/** What macOS files hwio's permissions under. */
const APP_ID = 'io.github.trenaryja.hwio'
const EXE = 'Contents/MacOS/hwio'
/** `POSIX_SPAWN_SETEXEC`: become the program, same process, rather than start it. */
const SETEXEC = 0x40

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')

/** The app's `Info.plist`, naming the program it was cloned from (`version`), so a new hwio reads as another app to build. */
const plistOf = (version: string) => {
	const strings = {
		CFBundleIdentifier: APP_ID,
		CFBundleName: 'hwio',
		CFBundleDisplayName: 'hwio',
		CFBundleExecutable: 'hwio',
		CFBundlePackageType: 'APPL',
		CFBundleVersion: version,
		NSCameraUsageDescription: 'hwio streams this camera to the apps and devices you choose.',
		NSMicrophoneUsageDescription: 'hwio streams this microphone to the apps and devices you choose.',
		NSLocalNetworkUsageDescription: 'hwio streams from the phones and cameras on your network.',
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${R.entries(strings)
	.map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`)
	.join('\n')}
<key>LSUIElement</key><true/>
</dict></plist>
`
}

/** Builds `app` around a clone of the running program, unless it's there already. */
const buildApp = (app: string) => {
	const { mtimeMs, size } = statSync(process.execPath)
	const plist = plistOf(`${mtimeMs}.${size}`)
	const built = join(app, 'Contents/Info.plist')
	const isBuilt = () => existsSync(built) && readFileSync(built, 'utf8') === plist
	if (isBuilt()) return
	mkdirSync(dirname(app), { recursive: true })
	const building = mkdtempSync(`${app}.`)
	try {
		mkdirSync(join(building, dirname(EXE)), { recursive: true })
		copyFileSync(process.execPath, join(building, EXE), constants.COPYFILE_FICLONE)
		writeFileSync(join(building, 'Contents/Info.plist'), plist)
		// By id, not the default (this very build), so what a person allowed outlives an update.
		const requirement = `-r=designated => identifier "${APP_ID}"`
		const signed = Bun.spawnSync(['codesign', '--force', '--sign', '-', requirement, building])
		if (!signed.success) throw new Error(signed.stderr.toString().trim())
		rmSync(app, { recursive: true, force: true })
		renameSync(building, app)
	} catch (error) {
		rmSync(building, { recursive: true, force: true })
		// Another hwio starting at once may have built it first.
		if (!isBuilt()) throw error
	}
}

/** A C `char *[]`, NULL last; `strings` must outlive its use. */
const pointers = (strings: readonly Buffer[]) => BigUint64Array.from([...strings.map((text) => BigInt(ptr(text))), 0n])
const cstring = (text: string) => Buffer.from(`${text}\0`)

/**
 * Goes on as macOS's app "hwio", in this same process: call it before anything else, as the command starts over.
 * - macOS files a camera, mic or screen permission under the app that started a program, and never asks for one that isn't built to use them, a background service say: as its own app, hwio is asked for once, whatever starts it.
 * - Returns when it already is, off macOS, or by throwing why it can't.
 */
export const becomeApp = () => {
	if (process.platform !== 'darwin' || process.execPath.endsWith(`.app/${EXE}`)) return
	const app = join(homedir(), '.cache/hwio/hwio.app')
	buildApp(app)
	const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
		posix_spawnattr_init: { args: [FFIType.ptr], returns: FFIType.i32 },
		posix_spawnattr_setflags: { args: [FFIType.ptr, FFIType.i16], returns: FFIType.i32 },
		responsibility_spawnattrs_setdisclaim: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
		posix_spawn: {
			args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
	})
	const attributes = new BigUint64Array(1)
	symbols.posix_spawnattr_init(ptr(attributes))
	symbols.posix_spawnattr_setflags(ptr(attributes), SETEXEC)
	symbols.responsibility_spawnattrs_setdisclaim(ptr(attributes), 1)
	const exe = join(app, EXE)
	const script = Bun.main.startsWith('/$bunfs/') ? [] : [Bun.main]
	const args = [exe, ...script, ...process.argv.slice(2)].map(cstring)
	const env = R.entries(process.env).map(([name, value]) => cstring(`${name}=${value}`))
	// Held in variables: nothing else keeps them from the garbage collector once they're bare addresses.
	const [path, argv, envp] = [cstring(exe), pointers(args), pointers(env)]
	const code = symbols.posix_spawn(null, ptr(path), null, ptr(attributes), ptr(argv), ptr(envp))
	throw new Error(`posix_spawn failed (errno ${code})`)
}
