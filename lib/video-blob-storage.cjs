const fs = require('node:fs')
const { Readable } = require('node:stream')

function getToken() {
  const token = process.env.BLOB_READ_WRITE_TOKEN
  if (!token) throw new Error('Blob storage is not configured for this service.')
  return token
}

async function putStream(pathname, stream, contentType) {
  const { put } = await import('@vercel/blob')
  return put(pathname, stream, {
    access: 'private',
    addRandomSuffix: false,
    contentType,
    token: getToken(),
  })
}

async function putFile(pathname, filePath, contentType) {
  return putStream(pathname, Readable.toWeb(fs.createReadStream(filePath)), contentType)
}

async function getPrivateBlob(pathname) {
  const { get } = await import('@vercel/blob')
  return get(pathname, { access: 'private', token: getToken() })
}

async function deleteBlob(pathname) {
  const { del } = await import('@vercel/blob')
  return del(pathname, { token: getToken() })
}

module.exports = { deleteBlob, getPrivateBlob, putFile, putStream }
