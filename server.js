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
  const envPath = path.join(root, '.env')
  if (!fs.existsSync(envPath)) return
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (match && !Object.hasOwn(process.env, match[1])) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '')
    }
  }
}

loadLocalEnvironment()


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

function sendJson(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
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
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Cache-Control': filePath.endsWith('.html') ? 'no-cache' : 'public, max-age=3600',
    })
    response.end(body)
  })
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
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
  if (request.method === 'GET') return serveStatic(request, response, url.pathname)
  response.writeHead(405, { Allow: 'GET' }).end('Method not allowed')
})

server.listen(PORT, '0.0.0.0', () => {
  console.log(`FRAME listening on http://localhost:${PORT}`)
})
