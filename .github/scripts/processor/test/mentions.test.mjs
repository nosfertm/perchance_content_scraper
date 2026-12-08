import test from 'node:test';
import assert from 'node:assert/strict';
import { isMention, mergeMentions, mentionsSummary } from '../../mentions.mjs';

const msg = (messageId, time, message, extra = {}) => ({ messageId, time, message, channel: 'chat', userNickname: 'Ann', ...extra });

test('isMention: either name, any case', () => {
    assert.equal(isMention(msg('a', 1, 'look at Characters.Quest')), true);
    assert.equal(isMention(msg('a', 1, 'thanks NosferTM!')), true);
    assert.equal(isMention(msg('a', 1, 'characters quest')), false);
    assert.equal(isMention({ messageId: 'a' }), false);
});

test('mergeMentions: mention with its parent and a reply chain', () => {
    const messages = [
        msg('r2', 40, 'me too', { replyingTo: 'r1' }),
        msg('r1', 30, 'nice', { replyingTo: 'm' }),
        msg('m', 20, 'found it on characters.quest', { replyingTo: 'p' }),
        msg('p', 10, 'where do I find bots?'),
        msg('x', 50, 'unrelated')
    ];
    const { threads, newMentions, newReplies } = mergeMentions(null, messages);
    assert.equal(threads.length, 1);
    assert.equal(newMentions.length, 1);
    assert.equal(threads[0].inReplyTo.messageId, 'p');
    assert.deepEqual(threads[0].replies.map(r => r.messageId), ['r1', 'r2']);
    assert.equal(newReplies.length, 2);
});

test('mergeMentions: replies in a later run join the stored thread; rescans add nothing', () => {
    const first = mergeMentions([], [msg('m', 20, 'nosfertm rocks')]);
    const second = mergeMentions(first.threads, [msg('m', 20, 'nosfertm rocks'), msg('r', 30, 'agreed', { replyingTo: 'm' })]);
    assert.equal(second.newMentions.length, 0);
    assert.deepEqual(second.newReplies.map(r => r.reply.messageId), ['r']);
    assert.equal(second.threads[0].replies.length, 1);
    assert.equal(first.threads[0].replies.length, 0, 'input threads are not mutated');

    const third = mergeMentions(second.threads, [msg('r', 30, 'agreed', { replyingTo: 'm' })]);
    assert.equal(third.newReplies.length + third.newMentions.length, 0);
});

test('mentionsSummary: new mentions and replies to older ones, HTML escaped', () => {
    const first = mergeMentions([], [msg('m', 20, 'nosfertm <b>hi</b>')]);
    const second = mergeMentions(first.threads, [msg('n', 40, 'characters.quest'), msg('r', 30, 'yo', { replyingTo: 'm' })]);
    const md = mentionsSummary(second);
    assert.match(md, /1 new, 1 new replies/);
    assert.match(md, /New replies to an earlier mention/);
    assert.match(md, /&lt;b&gt;hi&lt;\/b&gt;/);
    assert.match(md, /> > yo/);
    assert.match(mentionsSummary({ newMentions: [], newReplies: [] }), /- none/);
});
