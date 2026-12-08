/**
 * Comments that talk about the database (mentions.json on the scraper branch).
 *
 * A thread is a message whose text matches MENTION_PATTERN, plus every later
 * message that replies to it or to one of its replies. Threads are kept
 * between runs, so a reply posted after its mention was collected still joins
 * it in a later run.
 *
 *   [{ ...message, channel, inReplyTo: message | null, replies: [{ ...message, channel }] }]
 */

export const MENTION_PATTERN = /nosfertm|characters\.quest/i;

export function isMention(message) {
    return MENTION_PATTERN.test(message?.message ?? '');
}

/**
 * Adds this run's messages to the threads. Messages already stored (full runs
 * scan them again) are skipped.
 * @param {Array} threads - Threads from mentions.json
 * @param {Array} messages - Messages scanned this run, each with its channel
 * @returns {{ threads: Array, newMentions: Array, newReplies: Array<{ thread, reply }> }}
 */
export function mergeMentions(threads, messages) {
    threads = structuredClone(threads ?? []);
    const byId = new Map(messages.map(m => [m.messageId, m]));
    const threadOf = new Map();
    for (const thread of threads) {
        threadOf.set(thread.messageId, thread);
        for (const reply of thread.replies) threadOf.set(reply.messageId, thread);
    }

    const newMentions = [];
    const newReplies = [];
    // Oldest first, so a reply always comes after the message it answers
    for (const message of [...messages].sort((a, b) => a.time - b.time)) {
        if (threadOf.has(message.messageId)) continue;
        const parentThread = threadOf.get(message.replyingTo);
        if (parentThread) {
            parentThread.replies.push(message);
            threadOf.set(message.messageId, parentThread);
            newReplies.push({ thread: parentThread, reply: message });
        } else if (isMention(message)) {
            const thread = { ...message, inReplyTo: byId.get(message.replyingTo) ?? null, replies: [] };
            threads.push(thread);
            threadOf.set(message.messageId, thread);
            newMentions.push(thread);
        }
    }

    threads.sort((a, b) => b.time - a.time);
    for (const thread of threads) thread.replies.sort((a, b) => a.time - b.time);
    return { threads, newMentions, newReplies };
}

const authorOf = m => m.username || m.userNickname || m.publicId || 'Anonymous';
const timeOf = m => new Date(m.time).toISOString().slice(0, 16).replace('T', ' ');

function quote(m, depth = 1) {
    const text = (m.message ?? '').length > 1500 ? `${m.message.slice(0, 1500)}…` : (m.message ?? '');
    const prefix = '> '.repeat(depth);
    const body = text.replace(/</g, '&lt;').replace(/>/g, '&gt;').split('\n').map(line => prefix + line).join('\n');
    return `${prefix}**${authorOf(m)}** in #${m.channel}, ${timeOf(m)} UTC\n${prefix}\n${body}`;
}

/** Markdown for the job summary: this run's new mentions and new replies to older ones. */
export function mentionsSummary({ newMentions, newReplies }) {
    const lines = [`### Mentions of the database (${newMentions.length} new, ${newReplies.length} new replies)`];
    if (!newMentions.length && !newReplies.length) return `${lines[0]}\n\n- none\n`;

    for (const thread of newMentions) {
        if (thread.inReplyTo) lines.push(`Replying to:\n\n${quote(thread.inReplyTo, 2)}`);
        lines.push(quote(thread));
        for (const reply of thread.replies) lines.push(quote(reply, 2));
        lines.push('---');
    }

    // Replies to mentions collected in earlier runs
    const older = newReplies.filter(r => !newMentions.includes(r.thread));
    const byThread = new Map();
    for (const { thread, reply } of older) byThread.set(thread, [...(byThread.get(thread) ?? []), reply]);
    for (const [thread, replies] of byThread) {
        lines.push(`New replies to an earlier mention:\n\n${quote(thread)}`);
        for (const reply of replies) lines.push(quote(reply, 2));
        lines.push('---');
    }
    return lines.join('\n\n') + '\n';
}
