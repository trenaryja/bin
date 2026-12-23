import { z } from 'zod'

export type Voice = {
	name: string
	locale: string
	language: string
	sample: string
}

const VoiceMeta = z.object({ bio: z.string(), tags: z.array(z.string()) })

export type VoiceMeta = z.infer<typeof VoiceMeta>

const Favorite = z.object({ voice: z.string(), rate: z.number(), note: z.string().optional() })

export type Favorite = z.infer<typeof Favorite>

export const VISUALIZATION_MODES = ['waves', 'perlin', 'spectrum', 'pulse', 'rain', 'none'] as const

export type VisualizationMode = (typeof VISUALIZATION_MODES)[number]

export type TextSource = 'custom' | 'deterministic' | 'quote' | 'wikipedia'

export type Tab = 'favorites' | 'settings' | 'voices'

const KEY_ACTIONS = [
	'cycleVisualization',
	'help',
	'modeCustom',
	'modeDeterministic',
	'modeQuote',
	'modeWikipedia',
	'nextVoice',
	'play',
	'prevVoice',
	'quit',
	'rateDown',
	'rateDownBig',
	'rateUp',
	'rateUpBig',
	'save',
	'search',
	'stop',
	'tabNext',
	'tabPrev',
	'tagFilter',
	'toggleFavorite',
] as const

export type KeyAction = (typeof KEY_ACTIONS)[number]

export const SayxConfig = z.looseObject({
	defaultLanguage: z.string(),
	defaultRate: z.number(),
	defaultVisualization: z.enum(VISUALIZATION_MODES),
	deterministicPhrases: z.array(z.string()),
	highlightDelay: z.number(),
	favorites: z.array(Favorite),
	keybindings: z.record(z.enum(KEY_ACTIONS), z.string()),
	rateBigStep: z.number(),
	rateMax: z.number(),
	rateMin: z.number(),
	rateStep: z.number(),
	voices: z.record(z.string(), VoiceMeta),
})

export type SayxConfig = z.infer<typeof SayxConfig>

export type KeybindingMap = SayxConfig['keybindings']
