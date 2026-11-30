const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const root = __dirname
const publicDir = path.join(root, 'public')


const PORT = Number(process.env.PORT || 3000)
const appConfig = {
  title: process.env.STREAM_TITLE || 'FRAME',
  quality: process.env.DEFAULT_STREAM_QUALITY || 'auto',
}

function loadLocalEnvironment() {
  for (const filename of ['.env.development.local', '.env']) {
    const envPath = path.join(root, filename)
    if (!fs.existsSync(envPath)) continue
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
      if (match && !Object.hasOwn(process.env, match[1])) {
        process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '')
      }
    }
  }
}

loadLocalEnvironment()

const { createHmac, randomUUID, timingSafeEqual } = require('node:crypto')
const { Readable, Transform } = require('node:stream')
const { desc, eq, sql } = require('drizzle-orm')
const { db, pool, videoJobs } = require('./lib/video-jobs-db.cjs')
const { deleteBlob, getPrivateBlob, putStream } = require('./lib/video-blob-storage.cjs')
const { startProcessingWorker } = require('./lib/video-worker.cjs')

const MAX_UPLOAD_BYTES = 250 * 1024 * 1024
const allowedVideoTypes = new Set([
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska',
  'video/x-msvideo', 'video/mpeg', 'video/ogg', 'video/3gpp', 'application/octet-stream',
])
const supportedVideoExtensions = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.mpeg', '.mpg', '.ogv', '.ogg', '.3gp'])
const outputTypes = new Set(['mp4', 'webm', 'hls'])
const profiles = new Set(['compact', 'balanced', 'quality'])

const seedTitles = [
  { id: 'blue-hour', 
    title: 'After the Blue Hour', 
    category: 'Documentary', 
    year: 2025, 
    duration: '48 min', 
    description: `A quiet journey to the edge of the day, 
                  where the last light changes everything.`, 
    image: '/stream-catalog.png', 
    tone: 'blue', 
    featured: true 
  },
  { id: 'wild-lines', 
    title: 'Wild Lines', 
    category: 'Nature', 
    year: 2024, 
    duration: '52 min', 
    description: 'Following the hidden paths that connect the world’s wild places.', 
    image: '', 
    tone: 'green' 
  },
  { id: 'city-of-glass', 
    title: 'City of Glass', 
    category: 'Culture', 
    year: 2025, 
    duration: '39 min', 
    description: 'An intimate portrait of a city built from many different stories.', 
    image: '', 
    tone: 'rose' 
  },
  { id: 'the-long-way', 
    title: 'The Long Way', 
    category: 'Adventure', 
    year: 2023, 
    duration: '1 hr 12 min', 
    description: 'Two friends take the unmarked road across a changing landscape.', 
    image: '', 
    tone: 'amber' 
  },
  { id: 'quiet-machines', 
    title: 'Quiet Machines', 
    category: 'Technology', 
    year: 2024, 
    duration: '44 min', 
    description: 'The makers rethinking our relationship with the things we use.', 
    image: '', 
    tone: 'violet' 
  },
]

let catalog = []
let catalogReady = false

async function initializeCatalog() {
  await new Promise((resolve) => setTimeout(resolve, 5400))
  catalog = seedTitles
  catalogReady = true
}

initializeCatalog()

function responseSecurityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Frame-Options': 'SAMEORIGIN',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...(process.env.NODE_ENV === 'production' ? { 'Strict-Transport-Security': 'max-age=63072000' } : {}),
  }
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    ...responseSecurityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

function serveStatic(request, response, pathname) {
  const requested = pathname === '/' ? '/index.html' : pathname
  const filePath = path.resolve(publicDir, `.${decodeURIComponent(requested)}`)
  if (!filePath.startsWith(`${publicDir}${path.sep}`) && filePath !== path.join(publicDir, 'index.html')) {
    response.writeHead(403).end('Forbidden')
    return
  }
  fs.readFile(filePath, (error, body) => {
    if (error) {
      response.writeHead(404).end('Not found')
      return
    }
    const type = filePath.endsWith('.css') ? 'text/css; charset=utf-8'
      : filePath.endsWith('.js') ? 'text/javascript; charset=utf-8'
        : filePath.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8'
    response.writeHead(200, {
      ...responseSecurityHeaders(),
      'Content-Type': type,
      'Cache-Control': /\.(html|js|css)$/.test(filePath) ? 'no-cache' : 'public, max-age=3600',
    })
    response.end(body)
  })
}

function toPublicJob(job) {
  const outputAssets = (job.outputAssets || job.output_assets || []).map((asset) => ({
    filename: asset.filename,
    contentType: asset.contentType,
    sizeBytes: asset.sizeBytes,
    url: `/api/jobs/${job.id}/assets/${encodeURIComponent(asset.filename)}`,
  }))
  return {
    id: job.id,
    originalFilename: job.originalFilename || job.original_filename,
    status: job.status,
    progress: job.progress,
    settings: job.settings,
    sourceMetadata: job.sourceMetadata || job.source_metadata || {},
    outputAssets,
    error: job.errorMessage || job.error_message || null,
    createdAt: job.createdAt || job.created_at,
    completedAt: job.completedAt || job.completed_at || null,
  }
}

function studioSessionToken(secret, expiresAt = Date.now() + 8 * 60 * 60 * 1000) {
  const payload = String(expiresAt)
  const signature = createHmac('sha256', secret).update(`frame-studio-session-v1:${payload}`).digest('base64url')
  return `${payload}.${signature}`
}

function studioAccess(request) {
  const secret = process.env.VIDEO_STUDIO_ACCESS_KEY
  const required = process.env.NODE_ENV === 'production' || Boolean(secret)
  if (!required) return { required: false, configured: true, authorized: true }
  if (!secret || Buffer.byteLength(secret) < 32) return { required: true, configured: false, authorized: false }
  const cookie = String(request.headers.cookie || '').split(';').map((part) => part.trim())
    .find((part) => part.startsWith('frame_studio_session='))
  const candidate = cookie ? cookie.slice('frame_studio_session='.length) : ''
  const [expiryValue, signature = ''] = candidate.split('.')
  const expiresAt = Number(expiryValue)
  const expected = Number.isFinite(expiresAt) && expiresAt > Date.now() ? studioSessionToken(secret, expiresAt).split('.')[1] : ''
  const matches = Boolean(expected) && Buffer.byteLength(signature) === Buffer.byteLength(expected)
    && timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  return { required: true, configured: true, authorized: matches }
}

async function readSmallJson(request, maxBytes = 2048) {
  const chunks = []
  let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes > maxBytes) throw new Error('Request body is too large.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

async function unlockStudio(request, response) {
  const secret = process.env.VIDEO_STUDIO_ACCESS_KEY
  if (!secret || Buffer.byteLength(secret) < 32) return sendJson(response, 503, { error: 'Set VIDEO_STUDIO_ACCESS_KEY to a random value at least 32 characters long.' })
  let submittedKey = ''
  try {
    const body = await readSmallJson(request)
    submittedKey = typeof body.key === 'string' ? body.key : ''
  } catch {
    return sendJson(response, 400, { error: 'Enter a valid studio access key.' })
  }
  const expected = createHmac('sha256', secret).update(secret).digest()
  const provided = createHmac('sha256', secret).update(submittedKey).digest()
  if (!timingSafeEqual(provided, expected)) return sendJson(response, 401, { error: 'That studio access key was not accepted.' })
  const isHttps = process.env.NODE_ENV === 'production' || String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https'
  const cookieAttributes = isHttps ? '; Secure; SameSite=None' : '; SameSite=Strict'
  response.writeHead(204, {
    ...responseSecurityHeaders(),
    'Set-Cookie': `frame_studio_session=${studioSessionToken(secret)}; Path=/api; HttpOnly; Max-Age=28800${cookieAttributes}`,
    'Cache-Control': 'no-store',
  })
  response.end()
}

async function listJobs(response) {
  const jobs = await db.select().from(videoJobs).orderBy(desc(videoJobs.createdAt)).limit(30)
  return sendJson(response, 200, { jobs: jobs.map(toPublicJob) })
}

async function getJob(response, jobId) {
  const [job] = await db.select().from(videoJobs).where(eq(videoJobs.id, jobId)).limit(1)
  if (!job) return sendJson(response, 404, { error: 'Processing job not found.' })
  return sendJson(response, 200, { job: toPublicJob(job) })
}

function uploadLimiter(request) {
  let received = 0
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length
      if (received > MAX_UPLOAD_BYTES) {
        callback(new Error('Video exceeds the 250 MB upload limit.'))
        return
      }
      callback(null, chunk)
    },
  })
  request.pipe(limiter)
  return limiter
}

async function createVideoJob(request, response, url) {
  const contentType = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (!allowedVideoTypes.has(contentType)) {
    request.resume()
    return sendJson(response, 415, { error: 'Upload an MP4, MOV, WebM, MKV, AVI, MPEG, OGG, or 3GPP video.' })
  }

  const contentLength = Number(request.headers['content-length'])
  if (Number.isFinite(contentLength) && contentLength > MAX_UPLOAD_BYTES) {
    request.resume()
    return sendJson(response, 413, { error: 'Video exceeds the 250 MB upload limit.' })
  }

  const format = url.searchParams.get('format') || 'mp4'
  const profile = url.searchParams.get('profile') || 'balanced'
  if (!outputTypes.has(format) || !profiles.has(profile)) {
    request.resume()
    return sendJson(response, 400, { error: 'Choose a supported format and quality profile.' })
  }

  let originalFilename
  try {
    originalFilename = decodeURIComponent(String(request.headers['x-file-name'] || 'video-upload'))
  } catch {
    request.resume()
    return sendJson(response, 400, { error: 'The upload filename is invalid.' })
  }
  originalFilename = path.basename(originalFilename.replaceAll('\\', '/')).slice(0, 180)
  if (!originalFilename || originalFilename.startsWith('.')) {
    request.resume()
    return sendJson(response, 400, { error: 'The upload filename is invalid.' })
  }
  if (contentType === 'application/octet-stream' && !supportedVideoExtensions.has(path.extname(originalFilename).toLowerCase())) {
    request.resume()
    return sendJson(response, 415, { error: 'The file type is not a supported video format.' })
  }

  const [activeJobs] = await db.select({ count: sql`count(*)::int` }).from(videoJobs)
    .where(sql`status IN ('queued', 'processing')`)
  if (activeJobs.count >= 20) {
    request.resume()
    return sendJson(response, 429, { error: 'The processing queue is full. Try again when a job completes.' })
  }

  const jobId = randomUUID()
  const sourceBlobPath = `video-jobs/${jobId}/source/${originalFilename}`
  const limiter = uploadLimiter(request)
  let blobCreated = false
  try {
    await putStream(sourceBlobPath, Readable.toWeb(limiter), contentType)
    blobCreated = true
    const now = new Date()
    const [job] = await db.insert(videoJobs).values({
      id: jobId,
      originalFilename,
      sourceBlobPath,
      status: 'queued',
      progress: 0,
      settings: { format, profile, sizeBytes: Number.isFinite(contentLength) ? contentLength : null },
      sourceMetadata: {},
      outputAssets: [],
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      completedAt: null,
    }).returning()
    return sendJson(response, 202, { job: toPublicJob(job) })
  } catch (error) {
    limiter.destroy()
    if (blobCreated) await deleteBlob(sourceBlobPath).catch(() => {})
    const status = /250 MB/.test(error.message) ? 413 : 503
    return sendJson(response, status, { error: status === 413 ? error.message : 'Could not store the uploaded video. Check Blob and database configuration.' })
  }
}

async function streamJobAsset(response, jobId, filename) {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(filename) || filename.includes('..')) {
    return sendJson(response, 400, { error: 'Invalid output asset name.' })
  }
  const [job] = await db.select().from(videoJobs).where(eq(videoJobs.id, jobId)).limit(1)
  if (!job || job.status !== 'completed') return sendJson(response, 404, { error: 'Output asset not found.' })
  const asset = (job.outputAssets || []).find((item) => item.filename === filename)
  if (!asset) return sendJson(response, 404, { error: 'Output asset not found.' })
  const blob = await getPrivateBlob(asset.pathname)
  if (!blob) return sendJson(response, 404, { error: 'Output asset not found in storage.' })
  response.writeHead(200, {
    ...responseSecurityHeaders(),
    'Content-Type': asset.contentType || 'application/octet-stream',
    'Content-Length': String(asset.sizeBytes),
    'Cache-Control': 'private, max-age=300',
  })
  Readable.fromWeb(blob.stream).pipe(response)
}

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
  if (request.method === 'GET' && url.pathname === '/api/session') {
    const access = studioAccess(request)
    return sendJson(response, 200, { required: access.required, configured: access.configured, authenticated: access.authorized })
  }
  if (request.method === 'POST' && url.pathname === '/api/session') return unlockStudio(request, response)
  if (url.pathname.startsWith('/api/jobs')) {
    const access = studioAccess(request)
    if (!access.authorized) {
      const status = access.configured ? 401 : 503
      return sendJson(response, status, { error: access.configured ? 'Unlock FRAME Studio to manage processing jobs.' : 'Studio access is not configured. Set VIDEO_STUDIO_ACCESS_KEY to a random value of at least 32 characters in the runtime environment.' })
    }
  }
  if (request.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(response, 200, { ok: true, service: 'frame-stream', catalogReady, 
      defects: ['config-load-order', 'unawaited-catalog-init'] })
  }
  if (request.method === 'GET' && url.pathname === '/api/config') {
    return sendJson(response, 200, { title: appConfig.title, quality: appConfig.quality })
  }
  if (request.method === 'GET' && url.pathname === '/api/videos') {
    if (!catalogReady) return sendJson(response, 503, { error: 'Catalog is still initializing', retryAfterMs: 350 })
    const query = (url.searchParams.get('q') || '').toLowerCase()
    const category = url.searchParams.get('category') || 'All'
    const videos = catalog.filter((video) => {
      const matchesQuery = `${video.title} ${video.category} ${video.description}`.toLowerCase().includes(query)
      return matchesQuery && (category === 'All' || video.category === category)
    })
    return sendJson(response, 200, { videos, categories: ['All', ...new Set(catalog.map((video) => video.category))] })
  }
  if (request.method === 'GET' && url.pathname.startsWith('/api/videos/')) {
    if (!catalogReady) return sendJson(response, 503, { error: 'Catalog is still initializing', retryAfterMs: 350 })
    const video = catalog.find((item) => item.id === url.pathname.split('/').pop())
    return video ? sendJson(response, 200, { video }) : sendJson(response, 404, { error: 'Title not found' })
  }
  if (request.method === 'POST' && url.pathname === '/api/jobs') return createVideoJob(request, response, url)
  if (request.method === 'GET' && url.pathname === '/api/jobs') return listJobs(response)

  const uuidPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
  const jobMatch = url.pathname.match(new RegExp(`^/api/jobs/(${uuidPattern})$`, 'i'))
  if (request.method === 'GET' && jobMatch) return getJob(response, jobMatch[1])
  const assetMatch = url.pathname.match(new RegExp(`^/api/jobs/(${uuidPattern})/assets/([^/]+)$`, 'i'))
  if (request.method === 'GET' && assetMatch) {
    try {
      return streamJobAsset(response, assetMatch[1], decodeURIComponent(assetMatch[2]))
    } catch {
      return sendJson(response, 400, { error: 'Invalid output asset name.' })
    }
  }
  if (url.pathname.startsWith('/api/')) return sendJson(response, 404, { error: 'API route not found.' })
  if (request.method === 'GET') return serveStatic(request, response, url.pathname)
  response.writeHead(405, { Allow: 'GET, POST' }).end('Method not allowed')
}

const server = http.createServer((request, response) => {
  handleRequest(request, response).catch((error) => {
    console.error('[server] Request failed:', error.message)
    if (!response.headersSent) sendJson(response, 500, { error: 'The request could not be completed.' })
    else response.destroy(error)
  })
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`FRAME monolith listening on http://localhost:${PORT}`)
  startProcessingWorker()
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    server.close()
    await pool.end().catch(() => {})
    process.exit(0)
  })
}
