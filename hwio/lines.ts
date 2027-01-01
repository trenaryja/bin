/** Each line of `stream` as it comes, trimmed. `tail: false` drops a last one that no newline ended. */
export async function* lines(stream: ReadableStream<Uint8Array>, { tail = true } = {}) {
	const decoder = new TextDecoder()
	let rest = ''
	for await (const chunk of stream) {
		const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
		rest = parts.pop() ?? ''
		for (const line of parts) yield line.trim()
	}
	if (tail && rest.trim()) yield rest.trim()
}
