const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_MENU_IMAGE_BYTES,
  MYSQL_IMAGE_CHUNK_BYTES,
  appendMenuImageInChunks,
  parseMenuImageDataUrl,
  readLegacyMenuImageInChunks,
  readMenuImageInChunks
} = require('./menu-image');

function dataUrl(mimeType, buffer) {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

test('accepts supported image signatures and an omitted optional image', () => {
  const jpeg = parseMenuImageDataUrl(dataUrl('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0x00])));
  const png = parseMenuImageDataUrl(dataUrl(
    'image/png',
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  ));
  const webp = parseMenuImageDataUrl(dataUrl(
    'image/webp',
    Buffer.from('RIFF0000WEBP', 'ascii')
  ));

  assert.equal(jpeg.mimeType, 'image/jpeg');
  assert.equal(png.mimeType, 'image/png');
  assert.equal(webp.mimeType, 'image/webp');
  assert.equal(parseMenuImageDataUrl(null), null);
});

test('accepts a valid image at the 5 MB limit', () => {
  const image = Buffer.alloc(MAX_MENU_IMAGE_BYTES, 0x5a);
  image[0] = 0xff;
  image[1] = 0xd8;
  image[2] = 0xff;

  const parsed = parseMenuImageDataUrl(dataUrl('image/jpeg', image));
  assert.equal(parsed.buffer.length, MAX_MENU_IMAGE_BYTES);
  assert.equal(parsed.mimeType, 'image/jpeg');
});

test('rejects unsupported, mismatched, malformed, and oversized image data', () => {
  assert.throws(
    () => parseMenuImageDataUrl('data:image/svg+xml;base64,PHN2Zy8+'),
    /JPG, PNG, or WebP/
  );
  assert.throws(
    () => parseMenuImageDataUrl(dataUrl('image/png', Buffer.from([0xff, 0xd8, 0xff]))),
    /does not match/
  );
  assert.throws(
    () => parseMenuImageDataUrl('data:image/jpeg;base64,%%%'),
    /JPG, PNG, or WebP/
  );
  assert.throws(
    () => parseMenuImageDataUrl(dataUrl('image/jpeg', Buffer.alloc(MAX_MENU_IMAGE_BYTES + 1, 0xff))),
    /5 MB or smaller/
  );
});

test('writes and reads image bytes in MySQL-safe chunks', async () => {
  const image = Buffer.alloc(MYSQL_IMAGE_CHUNK_BYTES * 3 + 17);
  for (let index = 0; index < image.length; index += 1) {
    image[index] = index % 251;
  }

  const writtenChunks = [];
  const writeConnection = {
    async query(sql, values) {
      assert.match(sql, /INSERT INTO product_image_chunks/);
      writtenChunks.push({ index: values[1], data: values[2] });
      return [{ affectedRows: 1 }];
    }
  };
  await appendMenuImageInChunks(writeConnection, 12, image);

  assert.equal(writtenChunks.length, 4);
  assert.ok(writtenChunks.every(chunk => chunk.data.length <= MYSQL_IMAGE_CHUNK_BYTES));
  assert.deepEqual(Buffer.concat(writtenChunks.map(chunk => chunk.data)), image);

  const readConnection = {
    async query(sql) {
      assert.match(sql, /FROM product_image_chunks/);
      return [[
        ...writtenChunks.map(chunk => ({
          chunk_index: chunk.index,
          image_chunk: chunk.data
        }))
      ]];
    }
  };
  const restoredImage = await readMenuImageInChunks(readConnection, 12, String(image.length));
  assert.deepEqual(restoredImage, image);

  const legacyConnection = {
    async query(sql, [start, length]) {
      assert.match(sql, /SUBSTRING\(image_data/);
      return [[{ image_chunk: image.subarray(start - 1, start - 1 + length) }]];
    }
  };
  const restoredLegacyImage = await readLegacyMenuImageInChunks(
    legacyConnection,
    12,
    image.length
  );
  assert.deepEqual(restoredLegacyImage, image);
});
