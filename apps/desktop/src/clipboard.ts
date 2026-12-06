export interface ClipboardPayload { text?: string; png?: string; }
export async function readClipboard(clipboard: { read(): Promise<Array<{ types: string[]; getType(type: string): Promise<unknown> }>>; readText(): Promise<string> }): Promise<ClipboardPayload | undefined> {
  const items = await clipboard.read();
  const image = items.find((item) => item.types.includes('image/png'));
  if (image) {
    const blob = await image.getType('image/png');
    if (!(blob instanceof Blob)) throw new Error('Clipboard did not return an image');
    if (blob.size > 32 * 1024 * 1024) throw new Error('Clipboard image is too large');
    return { png: Buffer.from(await blob.arrayBuffer()).toString('base64') };
  }
  const text = await clipboard.readText();
  if (new TextEncoder().encode(text).byteLength > 65536) throw new Error('Clipboard text is too large');
  return text ? { text } : undefined;
}
