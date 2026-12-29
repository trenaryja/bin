/** Each program hwio drives but doesn't ship, and how its owner gets it. */
const TOOLS = {
	ffmpeg: { darwin: 'brew install ffmpeg', win32: 'winget install Gyan.FFmpeg', linux: 'apt install ffmpeg' },
	adb: {
		darwin: 'brew install android-platform-tools',
		win32: 'winget install Google.PlatformTools',
		linux: 'apt install adb',
	},
	scrcpy: { darwin: 'brew install scrcpy', win32: 'winget install Genymobile.scrcpy', linux: 'apt install scrcpy' },
	obs: {
		darwin: 'brew install --cask obs',
		win32: 'winget install OBSProject.OBSStudio',
		linux: 'apt install obs-studio',
	},
	xrandr: { linux: 'apt install x11-xserver-utils' },
} as const satisfies Record<string, Partial<Record<NodeJS.Platform, string>>>
type Tool = keyof typeof TOOLS

/** What to do about a tool that isn't there. */
export const installHint = (tool: Tool) => {
	const commands: Partial<Record<NodeJS.Platform, string>> = TOOLS[tool]
	const command = commands[process.platform]
	return `${tool} isn't installed, or isn't on PATH${command ? `: ${command}` : ''}`
}

/** The owner's own copy of `tool`. */
export const toolPath = (tool: Tool) => {
	const path = Bun.which(tool)
	if (!path) throw new Error(installHint(tool))
	return path
}
