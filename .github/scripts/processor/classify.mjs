/**
 * Character classification by an AI provider, several characters per call.
 *
 * The prompt is the validation prompt of the old processor
 * (process_scraped_characters.js, classifyCharacter) adapted to a batch: each
 * character gets an id and the answer is a JSON array with one analysis per
 * id, plus an imagePrompt used when the character has no avatar.
 *
 * categories.json has ~3600 tags, too many for the smaller free models, so
 * the prompt carries each category with its most used tags only; new tags
 * are allowed.
 */
import { ProviderError } from './providers.mjs';
import { normalizeText } from './dedup.mjs';

const FIELD_LIMITS = { roleInstruction: 6000, reminderMessage: 1000, userRole: 1000, firstMessage: 1000 };

const truncate = (text, limit) => {
    const value = String(text ?? '');
    return value.length > limit ? `${value.slice(0, limit)}…` : value;
};

/**
 * Each category with its most used tags (counted in the database manifests,
 * case-insensitive), topped up with the first tags of categories.json.
 */
export function summarizeCategories(categoriesJson, manifests, perCategory = 40) {
    return categoriesJson.map(category => {
        const listed = [...(category.tags?.general ?? []), ...(category.tags?.nsfw ?? [])];
        const spelling = new Map(listed.map(tag => [tag.toLowerCase(), tag]));
        const counts = new Map();   // lower case -> { tag, count }
        for (const manifest of manifests) {
            for (const [name, value] of Object.entries(manifest?.categories ?? {})) {
                if (name.toLowerCase() !== category.name.toLowerCase()) continue;
                for (const tag of [].concat(value ?? [])) {
                    if (typeof tag !== 'string' || !tag.trim()) continue;
                    const key = tag.trim().toLowerCase();
                    const item = counts.get(key) ?? { tag: spelling.get(key) ?? tag.trim(), count: 0 };
                    item.count++;
                    counts.set(key, item);
                }
            }
        }
        const tags = [...counts.values()].sort((a, b) => b.count - a.count).map(t => t.tag);
        for (const tag of listed) {
            if (tags.length >= perCategory) break;
            if (!counts.has(tag.toLowerCase())) tags.push(tag);
        }
        return {
            name: category.name,
            description: category.description,
            required: !!category.required,
            nsfw_only: !!category.nsfw_only,
            tags: tags.slice(0, perCategory)
        };
    });
}

/** The text the AI sees for one character. */
const characterName = character => character.name || 'Character';

function characterPayload(id, character) {
    const name = characterName(character);
    const user = character.userCharacter?.name || 'User';
    const fill = text => String(text ?? '').replaceAll('{{char}}', name).replaceAll('{{user}}', user);
    const firstMessage = [].concat(character.initialMessages ?? [])[0];
    return {
        id,
        name,
        roleInstruction: truncate(fill(character.roleInstruction), FIELD_LIMITS.roleInstruction),
        reminderMessage: truncate(fill(character.reminderMessage), FIELD_LIMITS.reminderMessage),
        userRole: truncate(fill(character.userCharacter?.roleInstruction), FIELD_LIMITS.userRole),
        firstMessage: truncate(fill(typeof firstMessage === 'string' ? firstMessage : firstMessage?.content), FIELD_LIMITS.firstMessage)
    };
}

export function buildPrompt(entries, categoriesSummary) {
    const characters = entries.map((entry, id) => characterPayload(id, entry.character));
    return `Analyze each of the following ${characters.length} characters and perform a comprehensive validation.

### Validation Criteria (one object per character)
1. id and name: the character's id and name, exactly as given.
2. rating: "sfw" | "nsfw". Whether the character is Safe for Work or Not Safe for Work.
3. charState: "valid" | "invalid" | "quarantine".
   - "valid": default. The character has complete, appropriate and coherent data.
   - "invalid": the character is nonsensical, trolling, incomplete or otherwise unusable.
   - "quarantine": the character contains ILLEGAL content (distinct from merely immoral, NSFW, explicit, lewd or potentially harmful content).
4. description: a concise, one-paragraph description of the character.
5. stateReason: if the character is "invalid", "quarantine" or needs manual review, explain why; otherwise null.
6. needsManualReview: true when the character is valid but lacks the data to be evaluated, or your confidence is low. Default false.
7. categories: object; each category name is a key and its value is an array of matching tags.
   - Use the category names exactly as listed below.
   - Use multiple tags from each category as needed; prefer the listed tags.
   - Categories marked required must always be present. Categories marked nsfw_only apply only to NSFW characters.
   - You may create a new tag inside a listed category when no listed tag fits. Do not create categories.
   - Leave a category out when nothing about the character fits it; never use "Unspecified", "Unknown", "None" or similar placeholder tags.
8. imagePrompt: one English sentence describing the character's appearance for an image generator (gender, species, hair, clothes, art style).

### ATTENTION
- Your analysis must rely only on legality rather than morality.
- Lewd, explicit and violent content is allowed under proper categorization.
- Return ONLY a JSON array, one object per character, no Markdown and no explanations:
[{ "id": <number>, "name": "<name>", "rating": "sfw" | "nsfw", "charState": "valid" | "invalid" | "quarantine", "description": "<summary>", "stateReason": "<reason>" | null, "needsManualReview": <boolean>, "categories": { "<category name>": ["<tag>"] }, "imagePrompt": "<appearance>" }]

### Available categories
${JSON.stringify(categoriesSummary, null, 2)}

### Characters
${JSON.stringify(characters, null, 2)}
`;
}

const toRating = value => [].concat(value ?? []).some(tag => String(tag).toLowerCase() === 'sfw') ? 'sfw' : 'nsfw';

/**
 * Analyses by id from an AI answer. Malformed items, unknown or repeated ids
 * and items whose name is not the one sent with that id (a renumbered
 * answer) are dropped.
 */
export function parseAnalyses(text, names) {
    const count = names.length;
    const analyses = new Map();
    let data;
    try {
        data = JSON.parse(String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    } catch {
        return analyses;
    }
    const items = Array.isArray(data) ? data
        : Array.isArray(data?.characters) ? data.characters
        : Object.values(data ?? {}).find(Array.isArray) ?? [data];
    for (const item of items) {
        const id = Number(item?.id);
        if (!Number.isInteger(id) || id < 0 || id >= count || analyses.has(id)) continue;
        if (normalizeText(item.name) !== normalizeText(names[id])) continue;
        const charState = String(item.charState ?? '').toLowerCase();
        if (!['valid', 'invalid', 'quarantine'].includes(charState) || item.rating == null) continue;
        analyses.set(id, {
            rating: toRating(item.rating),
            charState,
            needsManualReview: item.needsManualReview === true,
            description: String(item.description ?? '').trim(),
            stateReason: item.stateReason ? String(item.stateReason) : null,
            categories: item.categories && typeof item.categories === 'object' ? item.categories : {},
            imagePrompt: String(item.imagePrompt ?? '').trim()
        });
    }
    return analyses;
}

const isQuota = error => error instanceof ProviderError && error.kind === 'quota';
const isRefusal = error => error instanceof ProviderError && error.kind === 'refused';

/**
 * Classifies entries in groups of perCall. Result per folder:
 *   { analysis, provider }  classified
 *   { refused: true }       every provider refused it (-> Manual Review)
 *   { pending: true }       not classified this run (stays in Raw)
 */
export async function classifyEntries(entries, chain, categoriesSummary, perCall = 5) {
    const results = new Map(entries.map(e => [e.folder, { pending: true }]));
    let stopped = false;

    /**
     * One call; a response without usable JSON is retried once on the next
     * provider (no other provider: the group just stays pending).
     */
    async function ask(group, skip = new Set()) {
        const { provider, text } = await chain.run(buildPrompt(group, categoriesSummary), { skip });
        const analyses = parseAnalyses(text, group.map(entry => characterName(entry.character)));
        if (analyses.size === 0 && !skip.has(provider)) {
            console.warn(`    ${provider}: no usable JSON, trying the next provider`);
            try {
                return await ask(group, new Set([...skip, provider]));
            } catch (error) {
                if (isQuota(error)) return;
                throw error;
            }
        }
        group.forEach((entry, id) => {
            if (analyses.has(id)) results.set(entry.folder, { analysis: analyses.get(id), provider });
        });
    }

    /** A single character that some provider refused: try the others. */
    async function askAlone(entry) {
        const skip = new Set();
        for (;;) {
            try {
                return await ask([entry], skip);
            } catch (error) {
                if (isRefusal(error) && error.provider && !skip.has(error.provider)) {
                    skip.add(error.provider);
                    continue;
                }
                if (isRefusal(error) || (isQuota(error) && skip.size > 0)) {
                    results.set(entry.folder, { refused: true });
                    return;
                }
                throw error;
            }
        }
    }

    for (let i = 0; i < entries.length && !stopped; i += perCall) {
        const group = entries.slice(i, i + perCall);
        try {
            try {
                await ask(group);
            } catch (error) {
                if (!isRefusal(error)) throw error;
                console.warn(`    Batch refused, retrying ${group.length} characters one by one`);
                for (const entry of group) await askAlone(entry);
            }
        } catch (error) {
            if (!isQuota(error)) throw error;
            console.warn(`    ${error.message}: the rest stays in Raw`);
            stopped = true;
        }
    }
    return results;
}
