// Shared core for compare-deps — fetchers, types, formatters.
// Used by both CLI and TUI entry points.

import { z } from 'zod'

export type Ecosystem = 'crate' | 'go' | 'npm'

export type PackageHealth = {
	name: string
	ecosystem: Ecosystem
	version: string | null
	license: string | null
	weeklyDownloads: number | null
	stars: number | null
	openIssues: number | null
	deps: number | null
	sizeBytes: number | null
	lastPublish: string | null
	lastCommit: string | null
}

export type SearchResult = {
	name: string
	description: string | null
	version: string | null
}

export function detectEcosystem(pkg: string): Ecosystem {
	// Go modules: github.com/..., golang.org/..., etc. Everything else defaults to npm (most common case)
	return /^[a-z]+\.[a-z]+\//.test(pkg) ? 'go' : 'npm'
}

export async function searchPackages(query: string, ecosystem: Ecosystem): Promise<SearchResult[]> {
	if (!query.trim()) return []

	switch (ecosystem) {
		case 'npm':
			return searchNpm(query)
		case 'crate':
			return searchCrates(query)
		case 'go':
			return searchGo(query)
	}
}

const parseReply = <Reply>(reply: z.ZodType<Reply>, source: string, data: unknown) => {
	const parsed = reply.safeParse(data)
	if (!parsed.success) throw new Error(`${source}: ${z.prettifyError(parsed.error)}`)
	return parsed.data
}

const NpmSearch = z.object({
	objects: z.array(
		z.object({
			package: z.object({ name: z.string(), description: z.string().nullish(), version: z.string().nullish() }),
		}),
	),
})

async function searchNpm(query: string): Promise<SearchResult[]> {
	const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(query)}&size=20`
	const res = await fetch(url)
	if (!res.ok) return []
	const data = parseReply(NpmSearch, 'npm search', await res.json())
	return data.objects.map((o) => ({
		name: o.package.name,
		description: o.package.description ?? null,
		version: o.package.version ?? null,
	}))
}

const CratesSearch = z.object({
	crates: z.array(
		z.object({ name: z.string(), description: z.string().nullish(), newest_version: z.string().nullish() }),
	),
})

async function searchCrates(query: string): Promise<SearchResult[]> {
	const url = `https://crates.io/api/v1/crates?q=${encodeURIComponent(query)}&per_page=20`
	const res = await fetch(url)
	if (!res.ok) return []
	const data = parseReply(CratesSearch, 'crates.io search', await res.json())
	return data.crates.map((c) => ({
		name: c.name,
		description: c.description ?? null,
		version: c.newest_version ?? null,
	}))
}

async function searchGo(query: string): Promise<SearchResult[]> {
	const url = `https://pkg.go.dev/search?q=${encodeURIComponent(query)}&m=package&limit=20`
	const res = await fetch(url, { headers: { Accept: 'text/html' } })
	if (!res.ok) return []
	const html = await res.text()

	// Parse search results from HTML (pkg.go.dev has no JSON API)
	const results: SearchResult[] = []
	const pattern =
		/data-href="\/([^"]+)"[\s\S]*?class="SearchSnippet-header-title"[^>]*>[^<]*<[\s\S]*?class="SearchSnippet-synopsis"[^>]*>([^<]*)</g

	for (const [, name, synopsis = ''] of html.matchAll(pattern))
		if (name !== undefined) results.push({ name, description: synopsis.trim() || null, version: null })

	// Fallback: simpler pattern
	if (results.length === 0) {
		// `@` is excluded from the module path so it can only start the version
		// suffix — otherwise the two `[^"]` runs overlap and backtrack quadratically.
		const simplePattern = /href="\/([^"@]+)(?:@[^"]*)?"\s+data-gtmc="search result"/g

		for (const [, name] of html.matchAll(simplePattern))
			if (name !== undefined) results.push({ name, description: null, version: null })
	}

	return results.slice(0, 20)
}

const ghCli = async (path: string) => {
	try {
		const proc = Bun.spawn(['gh', 'api', path], { stdout: 'pipe', stderr: 'ignore' })
		const text = await new Response(proc.stdout).text()
		if ((await proc.exited) === 0) return text
	} catch {
		// fall through
	}
	return null
}

// Try gh CLI first (handles auth), fall back to unauthenticated API
async function ghApi<Reply>(path: string, reply: z.ZodType<Reply>) {
	const text = await ghCli(path)
	if (text !== null) return parseReply(reply, `gh api ${path}`, JSON.parse(text))
	const res = await fetch(`https://api.github.com/${path}`)
	return res.ok ? parseReply(reply, `api.github.com/${path}`, await res.json()) : null
}

const GitHubRepo = z.object({
	stargazers_count: z.number().nullish(),
	open_issues_count: z.number().nullish(),
	pushed_at: z.string().nullish(),
	license: z.object({ spdx_id: z.string().nullish() }).nullish(),
})

function extractGitHubRepo(repoUrl: string): string | null {
	const match = /github\.com[/:]([^/]+\/[^./]+)/.exec(repoUrl)
	return match?.[1] ?? null
}

async function fetchGitHubStats(
	repo: string,
): Promise<{ stars: number | null; openIssues: number | null; lastCommit: string | null }> {
	const data = await ghApi(`repos/${repo}`, GitHubRepo)
	if (!data) return { stars: null, openIssues: null, lastCommit: null }
	return {
		stars: data.stargazers_count ?? null,
		openIssues: data.open_issues_count ?? null,
		lastCommit: data.pushed_at ?? null,
	}
}

// Only the latest version is validated: an ancient one with an odd shape must not sink the whole document.
const NpmPackument = z.object({
	'dist-tags': z.record(z.string(), z.string()).optional(),
	time: z.record(z.string(), z.unknown()).optional(),
	versions: z.record(z.string(), z.unknown()).optional(),
	// Old packuments carry `{ type, url }` here; it reads as unknown rather than failing the lookup.
	license: z.string().nullish().catch(null),
})

const NpmVersion = z.object({
	dependencies: z.record(z.string(), z.unknown()).optional(),
	dist: z.object({ unpackedSize: z.number().optional() }).optional(),
	repository: z.union([z.string(), z.object({ url: z.string().optional() })]).optional(),
})

const NpmDownloads = z.object({ downloads: z.number().optional() })

/** Unpacks the registry document. Split from fetchNpm so neither half is mostly `??` chains. */
function readNpmRegistry(packument: z.infer<typeof NpmPackument>, pkg: string) {
	const latest = packument['dist-tags']?.latest
	const published = latest ? packument.time?.[latest] : undefined
	const latestMeta = latest ? parseReply(NpmVersion, `npm ${pkg}@${latest}`, packument.versions?.[latest] ?? {}) : {}
	const repoField = latestMeta.repository

	return {
		dependencies: latestMeta.dependencies,
		dist: latestMeta.dist,
		lastPublish: typeof published === 'string' ? published : null,
		latest,
		license: packument.license ?? null,
		repoUrl: typeof repoField === 'string' ? repoField : (repoField?.url ?? ''),
	}
}

async function fetchNpm(pkg: string): Promise<PackageHealth> {
	const [reg, downloads = null] = await Promise.all([
		fetch(`https://registry.npmjs.org/${pkg}`).then(async (r) =>
			parseReply(NpmPackument, `npm ${pkg}`, await r.json()),
		),
		fetch(`https://api.npmjs.org/downloads/point/last-week/${pkg}`)
			.then(async (r) => NpmDownloads.safeParse(await r.json()).data?.downloads)
			.catch(() => null),
	])

	const meta = readNpmRegistry(reg, pkg)
	const repo = extractGitHubRepo(meta.repoUrl)
	const gh = repo ? await fetchGitHubStats(repo) : { stars: null, openIssues: null, lastCommit: null }

	return {
		name: pkg,
		ecosystem: 'npm',
		version: meta.latest ?? null,
		license: meta.license,
		weeklyDownloads: downloads,
		stars: gh.stars,
		openIssues: gh.openIssues,
		deps: meta.dependencies ? Object.keys(meta.dependencies).length : null,
		sizeBytes: meta.dist?.unpackedSize ?? null,
		lastPublish: meta.lastPublish,
		lastCommit: gh.lastCommit,
	}
}

const CrateReply = z.object({
	crate: z.object({
		repository: z.string().nullish(),
		newest_version: z.string().nullish(),
		recent_downloads: z.number().nullish(),
	}),
	versions: z.array(
		z.object({ license: z.string().nullish(), crate_size: z.number().nullish(), updated_at: z.string().nullish() }),
	),
})

async function fetchCrate(pkg: string): Promise<PackageHealth> {
	const res = await fetch(`https://crates.io/api/v1/crates/${pkg}`)
	if (!res.ok) throw new Error(`crates.io: package '${pkg}' not found`)
	const { crate, versions } = parseReply(CrateReply, `crates.io ${pkg}`, await res.json())
	const [latest] = versions

	const repoUrl = crate.repository ?? ''
	const repo = extractGitHubRepo(repoUrl)
	const gh = repo ? await fetchGitHubStats(repo) : { stars: null, openIssues: null, lastCommit: null }

	return {
		name: pkg,
		ecosystem: 'crate',
		version: crate.newest_version ?? null,
		license: latest?.license ?? null,
		weeklyDownloads: crate.recent_downloads ?? null,
		stars: gh.stars,
		openIssues: gh.openIssues,
		deps: null,
		sizeBytes: latest?.crate_size ?? null,
		lastPublish: latest?.updated_at ?? null,
		lastCommit: gh.lastCommit,
	}
}

async function fetchGo(pkg: string): Promise<PackageHealth> {
	const repoPath = /^github\.com\/([^/]+\/[^/]+)/.exec(pkg)?.[1]
	if (!repoPath) throw new Error(`go: only github.com modules are supported (got '${pkg}')`)

	const [ghData, tags] = await Promise.all([
		ghApi(`repos/${repoPath}`, GitHubRepo),
		ghApi(`repos/${repoPath}/tags`, z.array(z.object({ name: z.string() }))),
	])

	if (!ghData) throw new Error(`go: GitHub repo '${repoPath}' not found`)
	const version = tags?.[0]?.name ?? null

	return {
		name: pkg,
		ecosystem: 'go',
		version,
		license: ghData.license?.spdx_id ?? null,
		weeklyDownloads: null,
		stars: ghData.stargazers_count ?? null,
		openIssues: ghData.open_issues_count ?? null,
		deps: null,
		sizeBytes: null,
		lastPublish: ghData.pushed_at ?? null,
		lastCommit: ghData.pushed_at ?? null,
	}
}

export async function fetchHealth(pkg: string, ecosystem: Ecosystem): Promise<PackageHealth> {
	switch (ecosystem) {
		case 'npm':
			return fetchNpm(pkg)
		case 'crate':
			return fetchCrate(pkg)
		case 'go':
			return fetchGo(pkg)
	}
}

export function fmtNum(n: number | null): string {
	if (n == null) return 'n/a'
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
	return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n)
}

export function fmtSize(n: number | null): string {
	if (n == null) return 'n/a'
	if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)} MB`
	return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`
}

export function fmtDate(d: string | null): string {
	return d ? d.replace(/T.*/, '') : 'n/a'
}

export function fmtVal(v: string | null): string {
	return v ?? 'n/a'
}

export type TableRow = {
	label: string
	values: string[]
}

export function buildTableRows(results: PackageHealth[]): TableRow[] {
	return [
		{ label: '', values: results.map((r) => r.name) },
		{ label: 'ecosystem', values: results.map((r) => r.ecosystem) },
		{ label: 'version', values: results.map((r) => fmtVal(r.version)) },
		{ label: 'license', values: results.map((r) => fmtVal(r.license)) },
		{ label: 'weekly dl', values: results.map((r) => fmtNum(r.weeklyDownloads)) },
		{ label: 'stars', values: results.map((r) => fmtNum(r.stars)) },
		{ label: 'open issues', values: results.map((r) => fmtNum(r.openIssues)) },
		{ label: 'deps', values: results.map((r) => fmtNum(r.deps)) },
		{ label: 'size', values: results.map((r) => fmtSize(r.sizeBytes)) },
		{ label: 'last publish', values: results.map((r) => fmtDate(r.lastPublish)) },
		{ label: 'last commit', values: results.map((r) => fmtDate(r.lastCommit)) },
	]
}

export function formatTable(results: PackageHealth[], bold = (text: string) => `\u{1B}[1m${text}\u{1B}[0m`): string {
	const rows = buildTableRows(results)
	const labelWidth = 14
	const colWidths = results.map((_, colIdx) => Math.max(...rows.map((row) => row.values[colIdx]?.length ?? 0)) + 2)

	return rows
		.map((row, rowIdx) => {
			const label = row.label.padEnd(labelWidth)
			const cols = row.values
				.map((val, colIdx) => {
					const padded = val.padEnd(colWidths[colIdx] ?? 0)
					return rowIdx === 0 ? bold(padded) : padded
				})
				.join('  ')
			return `${label}${cols}`
		})
		.join('\n')
}
