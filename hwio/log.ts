/** How much a log line matters, in ffmpeg's words: an error ends something, a warning needs a person, info narrates. */
export const LOG_LEVELS = ['error', 'warning', 'info'] as const
export type LogLevel = (typeof LOG_LEVELS)[number]

export type LogFields = { level?: LogLevel; phone?: string; stream?: string }

/** Where every part of hwio logs: one message, and what it's about. The edge formats it (`formatLog`). */
export type Log = (msg: string, fields?: LogFields) => void

/** `text`: `[phone stream] message`, for people. `json`: one object per line in VictoriaLogs' field names (`_time`, `_msg`; `app` and `phone` its stream fields), which `jq` and any JSON-lines ingest read too. */
export const LOG_FORMATS = ['text', 'json'] as const
export type LogFormat = (typeof LOG_FORMATS)[number]

export const formatLog = (format: LogFormat, msg: string, fields: LogFields = {}, time = new Date()) => {
	const { level = 'info', phone, stream } = fields
	if (format === 'json')
		return JSON.stringify({ _time: time.toISOString(), _msg: msg, level, app: 'hwio', phone, stream })
	const about = [phone, stream].filter(Boolean).join(' ')
	const mark = level === 'warning' ? '⚠ ' : level === 'error' ? 'error: ' : ''
	return `${about ? `[${about}] ` : ''}${mark}${msg}`
}

/** A `text` line back to its message and level, without what it's about. */
export const parseLogLine = (line: string): { msg: string; level: LogLevel } => {
	const [, mark, msg = line] = /^(?:\[[^\]]+\] )?(⚠ |error: )?(.*)$/.exec(line) ?? []
	return { msg, level: mark === '⚠ ' ? 'warning' : mark ? 'error' : 'info' }
}
