#!/usr/bin/env bun
// compare-deps TUI — interactive Clack interface with async package search
import { runCLI } from '@/lib'
import { AutocompletePrompt } from '@clack/core'
import { cancel, intro, isCancel, note, outro, select, spinner } from '@clack/prompts'
import chalk from 'chalk'
import type { Ecosystem, SearchResult } from './core'
import { fetchHealth, formatTable, searchPackages } from './core'

const asList = (value: string | string[] | undefined) => (value === undefined ? [] : [value].flat())

async function searchPrompt(ecosystem: Ecosystem) {
	type SearchOption = {
		value: string
		label: string
		hint?: string
	}
	let searchResults: SearchOption[] = []
	let fetchId = 0
	let debounceTimer: ReturnType<typeof setTimeout> | null = null

	const prompt = new AutocompletePrompt<SearchOption>({
		options() {
			return searchResults
		},
		multiple: true,
		render() {
			const title = `Search ${ecosystem} packages (type to search, space to select, enter to confirm)`

			if (this.state === 'submit')
				return `${chalk.gray('◇')}  ${title}\n${chalk.gray(`│  ${asList(this.value).join(', ')}`)}`
			if (this.state === 'cancel') return `${chalk.gray('◇')}  ${title}\n${chalk.gray('│  cancelled')}`

			const input = this.userInputWithCursor || chalk.dim('type to search...')
			const selected = this.selectedValues

			const lines = [`${chalk.cyan('◆')}  ${title}`, `${chalk.gray('│')}  ${input}`]

			if (selected.length > 0)
				lines.push(`${chalk.gray('│')}  ${chalk.dim(`selected: ${chalk.green(selected.join(', '))}`)}`)

			const filtered = this.filteredOptions

			if (filtered.length > 0) {
				lines.push(chalk.gray('│'))
				const maxVisible = 10
				const start = Math.max(0, this.cursor - Math.floor(maxVisible / 2))
				const visible = filtered.slice(start, start + maxVisible)

				for (const [i, opt] of visible.entries()) {
					const idx = start + i
					const isSelected = selected.includes(opt.value)
					const isFocused = idx === this.cursor
					const check = isSelected ? chalk.green('●') : chalk.dim('○')
					const label = isFocused ? chalk.underline(opt.label) : opt.label
					const hint = opt.hint ? chalk.dim(` — ${opt.hint}`) : ''
					const prefix = isFocused ? chalk.cyan('>') : ' '
					lines.push(`${chalk.gray('│')}  ${prefix} ${check} ${label}${hint}`)
				}

				if (filtered.length > maxVisible)
					lines.push(`${chalk.gray('│')}  ${chalk.dim(`  ... ${filtered.length - maxVisible} more`)}`)
			} else if (this.userInput.length > 0) lines.push(`${chalk.gray('│')}  ${chalk.dim('searching...')}`)

			lines.push(chalk.gray('│'), chalk.gray('└'))
			return lines.join('\n')
		},
		validate(value) {
			if (asList(value).length < 2) return 'Select at least 2 packages to compare'
		},
	})

	// Async search: debounce keystrokes and fetch from registry
	prompt.on('userInput', (input: string) => {
		if (debounceTimer) clearTimeout(debounceTimer)
		if (!input.trim()) {
			searchResults = []
			return
		}

		fetchId += 1
		const currentId = fetchId
		debounceTimer = setTimeout(() => {
			// A failed fetch reads as no results, the same as a registry's non-ok answer.
			void searchPackages(input, ecosystem)
				.catch(() => [])
				.then((results) => {
					// Only update if this is still the latest search
					if (currentId !== fetchId) return
					searchResults = results.map((r: SearchResult) => ({
						value: r.name,
						label: r.name + (r.version ? chalk.dim(`@${r.version}`) : ''),
						hint: r.description ?? undefined,
					}))
				})
		}, 200)
	})

	const answer = await prompt.prompt()
	return isCancel(answer) ? answer : asList(answer)
}

async function main() {
	intro('compare-deps')

	const ecosystem = await select<Ecosystem>({
		message: 'Which package ecosystem?',
		options: [
			{ value: 'npm', label: 'npm', hint: 'JavaScript / TypeScript' },
			{ value: 'crate', label: 'crates.io', hint: 'Rust' },
			{ value: 'go', label: 'Go modules', hint: 'Go (github.com only)' },
		],
	})

	if (isCancel(ecosystem)) {
		cancel('Cancelled.')
		process.exit(0)
	}

	const packages = await searchPrompt(ecosystem)

	if (isCancel(packages)) {
		cancel('Cancelled.')
		process.exit(0)
	}

	const s = spinner()
	s.start(`Fetching health data for ${packages.length} packages`)

	const results = await Promise.all(packages.map((pkg) => fetchHealth(pkg, ecosystem)))

	s.stop('Done')

	note(formatTable(results, chalk.bold), 'Comparison')

	const action = await select({
		message: 'What next?',
		options: [
			{ value: 'json', label: 'Copy as JSON' },
			{ value: 'search', label: 'New search' },
			{ value: 'done', label: 'Done' },
		],
	})

	if (isCancel(action) || action === 'done') {
		outro('Done.')
		return
	}

	if (action === 'json') {
		console.log(JSON.stringify(results, null, 2))
		outro('JSON printed.')
		return
	}

	// Only 'search' remains: start over.
	await main()
}

runCLI(main)
