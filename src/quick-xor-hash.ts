/**
 * QuickXorHash, the only file hash that a personal OneDrive returns.
 * @link https://learn.microsoft.com/en-us/onedrive/developer/code-snippets/quickxorhash
 */
export function quickXorHash(data: Buffer): string {
    const WIDTH_BITS = 160;
    const hash = Buffer.alloc(WIDTH_BITS / 8);
    for (let i = 0; i < data.length; i++) {
        const bit = (i * 11) % WIDTH_BITS;
        const byte = bit >> 3;
        const shifted = data[i] << (bit % 8);
        hash[byte] ^= shifted & 0xff;
        hash[(byte + 1) % hash.length] ^= shifted >> 8;
    }
    // The length is added to the last 8 bytes, in little endian
    const length = Buffer.alloc(8);
    length.writeBigUInt64LE(BigInt(data.length));
    for (let i = 0; i < length.length; i++) {
        hash[hash.length - length.length + i] ^= length[i];
    }
    return hash.toString('base64');
}
