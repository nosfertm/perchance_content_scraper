/**
 * Processor state kept between runs (scrape/perchance_comments/processor-state.json):
 *   providers  per AI provider: { day: 'YYYY-MM-DD' (UTC), calls, exhaustedUntil: ISO date | null }
 *   attempts   per Raw folder: how many runs failed to get an avatar for it
 */
import fs from 'node:fs';
import path from 'node:path';

export function loadState(file) {
    try {
        const state = JSON.parse(fs.readFileSync(file, 'utf8'));
        return { providers: state.providers ?? {}, attempts: state.attempts ?? {} };
    } catch {
        return { providers: {}, attempts: {} };
    }
}

export function saveState(file, state) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n');
}
