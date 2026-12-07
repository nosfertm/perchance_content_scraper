// Fixture builders shared by the processor tests
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'processor-'));

export function writeFile(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

export const shareGz = character => zlib.gzipSync(JSON.stringify({ addCharacter: character, quickAdd: false }));

/**
 * Writes a scraper queue folder: one .gz per version plus metadata.json (a list, oldest first).
 * versions: [{ fileId, character, fileHash? }]
 */
export function writeQueueFolder(dir, { name, author, versions, captured = null }) {
    const metadata = versions.map(v => ({
        folderName: path.basename(dir),
        characterName: name,
        characterName_Sanitized: name,
        fileId: `${v.fileId}.gz`,
        link: `https://perchance.org/ai-character-chat?data=${name}~${v.fileId}.gz`,
        shareLinkFileHash: v.fileHash || '',
        authorName: author,
        authorId: 'author-id'
    }));
    for (const v of versions) writeFile(path.join(dir, `${v.fileId}.gz`), v.raw ?? shareGz(v.character));
    writeFile(path.join(dir, 'metadata.json'), JSON.stringify(metadata, null, 2));
    if (captured) writeFile(path.join(dir, 'capturedMessage.json'), JSON.stringify(captured, null, 2));
    return metadata;
}

/** Writes a published character folder in the database layout. */
export function writeDbFolder(dbRoot, rating, folder, { name, author, fileId, fileHash = '', roleInstruction = '' }) {
    const dir = path.join(dbRoot, 'ai-character-chat', 'characters', rating, folder);
    writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
        uuid: '00000000-0000-4000-8000-000000000000',
        name, author,
        shareUrl: `https://perchance.org/ai-character-chat?data=${name}~${fileId}.gz`,
        shareLinkFileHash: fileHash
    }, null, 2));
    writeFile(path.join(dir, 'src', 'roleInstruction.txt'), roleInstruction);
    return dir;
}
