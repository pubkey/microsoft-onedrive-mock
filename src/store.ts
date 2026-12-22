import * as crypto from 'crypto';
import { DriveItem } from './types';
import { quickXorHash } from './quick-xor-hash';

export const DRIVE_ID = '0123456789ABCDEF';
const ROOT_ID = `${DRIVE_ID}!sea8cc6beffdb43d7976fbc7da445c639`;

const MIME_TYPES: Record<string, string> = {
    json: 'application/json',
    txt: 'text/plain',
    html: 'text/html',
    css: 'text/css',
    js: 'application/javascript',
    xml: 'text/xml',
    csv: 'application/vnd.ms-excel',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    zip: 'application/zip'
};

type UploadSession = {
    parentId: string;
    filename: string;
    expirationDateTime: string;
    received: Buffer;
    /** The size of the file, known after the first chunk */
    total?: number;
};

type NewItem = {
    name: string;
    parentId: string;
    isFolder?: boolean;
    content?: Buffer;
};

export class DriveStore {
    private items: Map<string, DriveItem>;
    // To support delta we need a linear history of items created/updated/deleted
    private deltaHistory: DriveItem[];
    // Track active upload sessions
    private uploadSessions: Map<string, UploadSession>;
    /** How a session ended, the real API has different errors for both */
    private endedUploadSessions = new Map<string, 'completed' | 'cancelled'>();
    private readonly sessionSecret = crypto.randomBytes(32);

    constructor() {
        this.items = new Map();
        this.deltaHistory = [];
        this.uploadSessions = new Map();
    }

    /** The real API only has a precision of seconds */
    private now(): string {
        return new Date().toISOString().replace(/\.\d+Z$/, 'Z');
    }

    private getTags(id: string, version: number, contentVersion: number): { eTag: string, cTag: string } {
        const hex = id.split('!s')[1].toUpperCase();
        const guid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
        return {
            eTag: `"{${guid}},${version}"`,
            cTag: `"c:{${guid}},${contentVersion}"`
        };
    }

    /** The mime type only depends on the name, the Content-Type header of an upload is ignored */
    private getContentFields(name: string, content: Buffer) {
        const extension = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
        return {
            content,
            size: content.length,
            file: {
                mimeType: MIME_TYPES[extension] || 'application/octet-stream',
                hashes: { quickXorHash: quickXorHash(content) }
            }
        };
    }

    createItem(input: NewItem): DriveItem {
        const id = `${DRIVE_ID}!s${crypto.randomBytes(16).toString('hex')}`;
        return this.addItem(id, input);
    }

    private addItem(id: string, input: NewItem, parentReference?: DriveItem['parentReference']): DriveItem {
        const now = this.now();
        const item: DriveItem = {
            id,
            name: input.name,
            createdDateTime: now,
            lastModifiedDateTime: now,
            version: 1,
            contentVersion: 1,
            ...this.getTags(id, 1, 1),
            parentReference: parentReference || { id: this.getItem(input.parentId)!.id },
            ...(input.isFolder
                ? { size: 0, folder: { childCount: 0 } }
                : this.getContentFields(input.name, input.content || Buffer.alloc(0)))
        };
        this.items.set(id, item);
        this.addDeltaHistory(item);
        return item;
    }

    private saveUpdate(item: DriveItem, updates: Partial<DriveItem>, isContent: boolean): DriveItem {
        const version = item.version + 1;
        const contentVersion = item.contentVersion + (isContent ? 1 : 0);
        const updated: DriveItem = {
            ...item,
            ...updates,
            version,
            contentVersion,
            ...this.getTags(item.id, version, contentVersion),
            lastModifiedDateTime: this.now()
        };
        this.items.set(item.id, updated);
        this.addDeltaHistory(updated);
        return updated;
    }

    updateContent(item: DriveItem, content: Buffer): DriveItem {
        return this.saveUpdate(item, this.getContentFields(item.name, content), true);
    }

    updateMetadata(item: DriveItem, updates: { name?: string, parentId?: string }): DriveItem {
        return this.saveUpdate(item, {
            ...(updates.name ? { name: updates.name } : {}),
            ...(updates.parentId ? { parentReference: { id: this.getItem(updates.parentId)!.id } } : {})
        }, false);
    }

    /** 'root' is an alias for the id of the root folder */
    getItem(id: string): DriveItem | null {
        return this.items.get(id === 'root' ? ROOT_ID : id) || null;
    }

    isRoot(item: DriveItem): boolean {
        return item.id === ROOT_ID;
    }

    /** Names are unique in a folder and compared case-insensitive */
    getItemByName(parentId: string, name: string): DriveItem | null {
        const lowerName = name.toLowerCase();
        return this.listItems(parentId).find(child => child.name.toLowerCase() === lowerName) || null;
    }

    /** Returns 'dup 1.json' if 'dup.json' already exists */
    getFreeName(parentId: string, name: string): string {
        const dot = name.lastIndexOf('.');
        const base = dot > 0 ? name.slice(0, dot) : name;
        const extension = dot > 0 ? name.slice(dot) : '';
        let result = name;
        for (let i = 1; this.getItemByName(parentId, result); i++) {
            result = `${base} ${i}${extension}`;
        }
        return result;
    }

    getPath(item: DriveItem): string {
        const names: string[] = [];
        let current: DriveItem | null = item;
        while (current && !this.isRoot(current)) {
            names.unshift(encodeURIComponent(current.name));
            current = current.parentReference?.id ? this.getItem(current.parentReference.id) : null;
        }
        return ['/drive/root:', ...names].join('/');
    }

    /** Also deletes everything inside of a folder */
    deleteItem(id: string): boolean {
        const item = this.getItem(id);
        if (!item) return false;

        this.listItems(item.id).forEach(child => this.deleteItem(child.id));
        this.items.delete(item.id);
        this.addDeltaHistory({ ...item, deleted: { state: 'deleted' }, lastModifiedDateTime: this.now() });
        return true;
    }

    copyItem(item: DriveItem, parentId: string, name: string): DriveItem {
        // Read everything first, because a folder can be copied into itself
        type Tree = { item: DriveItem, children: Tree[] };
        const read = (source: DriveItem): Tree => ({ item: source, children: this.listItems(source.id).map(read) });
        const write = (tree: Tree, targetId: string, targetName: string): DriveItem => {
            const copy = this.createItem({
                name: targetName,
                parentId: targetId,
                isFolder: !!tree.item.folder,
                content: tree.item.content
            });
            tree.children.forEach(child => write(child, copy.id, child.item.name));
            return copy;
        };
        return write(read(item), parentId, name);
    }

    isInside(item: DriveItem, folderId: string): boolean {
        let current: DriveItem | null = item;
        while (current) {
            if (current.id === folderId) return true;
            current = current.parentReference?.id ? this.getItem(current.parentReference.id) : null;
        }
        return false;
    }

    listItems(parentId?: string): DriveItem[] {
        const allItems = Array.from(this.items.values());
        if (!parentId) return allItems;

        const parent = this.getItem(parentId);
        return parent ? allItems.filter(item => item.parentReference?.id === parent.id) : [];
    }

    getAllItems(): DriveItem[] {
        return Array.from(this.items.values());
    }

    clear(): void {
        this.items.clear();
        this.deltaHistory = [];
        this.uploadSessions.clear();
        this.endedUploadSessions.clear();

        // Always recreate a standard root folder
        this.addItem(ROOT_ID, { name: 'root', parentId: '', isFolder: true }, {});
    }

    // Upload Sessions
    createUploadSession(parentId: string, filename: string): { uploadUrl: string, expirationDateTime: string } {
        const sessionId = crypto.randomBytes(16).toString('hex');
        const expirationDateTime = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(); // 1 day
        this.uploadSessions.set(sessionId, { parentId, filename, expirationDateTime, received: Buffer.alloc(0) });

        // Return a relative URL path to be prefixed by the router.
        // Like on the real API, the url is signed, a changed url is rejected.
        return {
            uploadUrl: `/upload-sessions/${sessionId}?tempauth=${this.signSession(sessionId)}`,
            expirationDateTime
        };
    }

    private signSession(sessionId: string): string {
        return crypto.createHmac('sha256', this.sessionSecret).update(sessionId).digest('base64url');
    }

    isValidSessionSignature(sessionId: string, tempauth: unknown): boolean {
        const expected = Buffer.from(this.signSession(sessionId));
        const given = Buffer.from(typeof tempauth === 'string' ? tempauth : '');
        return given.length === expected.length && crypto.timingSafeEqual(given, expected);
    }

    getUploadSession(sessionId: string): UploadSession | null {
        return this.uploadSessions.get(sessionId) || null;
    }

    getUploadSessionEnd(sessionId: string): 'completed' | 'cancelled' | undefined {
        return this.endedUploadSessions.get(sessionId);
    }

    deleteUploadSession(sessionId: string, reason: 'completed' | 'cancelled' = 'completed'): void {
        if (this.uploadSessions.delete(sessionId)) {
            this.endedUploadSessions.set(sessionId, reason);
        }
    }

    // Delta History (simulated changes API)
    private addDeltaHistory(item: DriveItem) {
        // Items are never mutated, so no copy is needed
        this.deltaHistory.push(item);
    }

    getDelta(folder: DriveItem, token?: string): { items: DriveItem[], token: string } {
        const newToken = String(this.deltaHistory.length);
        if (token === 'latest') {
            return { items: [], token: newToken };
        }

        const start = token ? Math.max(0, parseInt(token, 10) || 0) : 0;
        // Only return the latest state of each item
        const latest = new Map<string, DriveItem>();
        for (const item of this.deltaHistory.slice(start)) {
            latest.set(item.id, item);
        }
        return {
            items: Array.from(latest.values()).filter(item => this.isInside(item, folder.id)),
            token: newToken
        };
    }
}

export const driveStore = new DriveStore();
// Initialize root on boot
driveStore.clear();
