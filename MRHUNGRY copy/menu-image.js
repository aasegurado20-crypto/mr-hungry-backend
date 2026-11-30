const MAX_MENU_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_MENU_IMAGE_BYTES / 3);
const MYSQL_IMAGE_CHUNK_BYTES = 256 * 1024;

function hasExpectedSignature(mimeType, buffer) {
  if (mimeType === 'image/jpeg') {
    return buffer.length >= 3 &&
      buffer[0] === 0xff &&
      buffer[1] === 0xd8 &&
      buffer[2] === 0xff;
  }

  if (mimeType === 'image/png') {
    return buffer.length >= 8 &&
      buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }

  return mimeType === 'image/webp' &&
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';
}

function parseMenuImageDataUrl(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  if (typeof value !== 'string') {
    throw new Error('Dish photo must be a JPG, PNG, or WebP image.');
  }

  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) {
    throw new Error('Dish photo must be a JPG, PNG, or WebP image.');
  }

  const [, mimeType, encodedImage] = match;
  if (encodedImage.length > MAX_BASE64_LENGTH) {
    throw new Error('Dish photo must be 5 MB or smaller.');
  }
  if (encodedImage.length % 4 !== 0) {
    throw new Error('Dish photo data is invalid. Please choose another image.');
  }

  const buffer = Buffer.from(encodedImage, 'base64');
  if (!buffer.length || buffer.toString('base64') !== encodedImage) {
    throw new Error('Dish photo data is invalid. Please choose another image.');
  }
  if (buffer.length > MAX_MENU_IMAGE_BYTES) {
    throw new Error('Dish photo must be 5 MB or smaller.');
  }
  if (!hasExpectedSignature(mimeType, buffer)) {
    throw new Error('The selected file does not match its JPG, PNG, or WebP image type.');
  }

  return { buffer, mimeType };
}

async function appendMenuImageInChunks(connection, productId, imageBuffer) {
  if (!Buffer.isBuffer(imageBuffer)) {
    throw new TypeError('Menu image data must be a Buffer.');
  }

  // Keep each MySQL text-protocol packet below servers configured with a 1 MiB packet limit.
  for (let offset = 0; offset < imageBuffer.length; offset += MYSQL_IMAGE_CHUNK_BYTES) {
    const chunk = imageBuffer.subarray(
      offset,
      Math.min(offset + MYSQL_IMAGE_CHUNK_BYTES, imageBuffer.length)
    );
    await connection.query(
      'INSERT INTO product_image_chunks (product_id, chunk_index, image_chunk) VALUES (?, ?, ?)',
      [productId, Math.floor(offset / MYSQL_IMAGE_CHUNK_BYTES), chunk]
    );
  }
}

async function readMenuImageInChunks(connection, productId, imageSize) {
  const totalBytes = Number(imageSize);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_MENU_IMAGE_BYTES) {
    throw new Error('Stored menu image has an invalid size.');
  }

  const [rows] = await connection.query(
    'SELECT chunk_index, image_chunk FROM product_image_chunks WHERE product_id = ? ORDER BY chunk_index ASC',
    [productId]
  );
  const expectedChunks = Math.ceil(totalBytes / MYSQL_IMAGE_CHUNK_BYTES);
  if (rows.length !== expectedChunks) {
    throw new Error('Stored menu image could not be read completely.');
  }

  const chunks = rows.map((row, index) => {
    const chunk = Buffer.isBuffer(row.image_chunk)
      ? row.image_chunk
      : Buffer.from(row.image_chunk || []);
    const expectedSize = Math.min(
      MYSQL_IMAGE_CHUNK_BYTES,
      totalBytes - index * MYSQL_IMAGE_CHUNK_BYTES
    );
    if (Number(row.chunk_index) !== index || chunk.length !== expectedSize) {
      throw new Error('Stored menu image could not be read completely.');
    }
    return chunk;
  });

  return Buffer.concat(chunks, totalBytes);
}

async function readLegacyMenuImageInChunks(connection, productId, imageSize) {
  const totalBytes = Number(imageSize);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_MENU_IMAGE_BYTES) {
    throw new Error('Stored menu image has an invalid size.');
  }

  const chunks = [];
  for (let offset = 0; offset < totalBytes; offset += MYSQL_IMAGE_CHUNK_BYTES) {
    const chunkSize = Math.min(MYSQL_IMAGE_CHUNK_BYTES, totalBytes - offset);
    const [rows] = await connection.query(
      'SELECT SUBSTRING(image_data, ?, ?) AS image_chunk FROM products WHERE product_id = ? LIMIT 1',
      [offset + 1, chunkSize, productId]
    );
    const value = rows[0]?.image_chunk;
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
    if (chunk.length !== chunkSize) {
      throw new Error('Stored menu image could not be read completely.');
    }
    chunks.push(chunk);
  }

  return Buffer.concat(chunks, totalBytes);
}

module.exports = {
  MAX_MENU_IMAGE_BYTES,
  MYSQL_IMAGE_CHUNK_BYTES,
  appendMenuImageInChunks,
  parseMenuImageDataUrl,
  readLegacyMenuImageInChunks,
  readMenuImageInChunks
};
