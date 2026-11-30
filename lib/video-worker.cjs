const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Readable } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { eq, sql } = require('drizzle-orm')
const { db, videoJobs } = require('./video-jobs-db.cjs')
const { getPrivateBlob, putFile } = require('./video-blob-storage.cjs')

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'
const profiles = {
  compact: { label: 'Compact', width: 854, height: 480, crf: 29, preset: 'veryfast' },
  balanced: { label: 'Balanced', width: 1280, height: 720, crf: 24, preset: 'veryfast' },
  quality: { label: 'High quality', width: 1920, height: 1080, crf: 20, preset: 'slow' },
}
let workerStarted = false
let polling = false

function runProcess(command, args, { timeoutMs = 0, onProgress, duration = 0, collectOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let progressBuffer = ''
    let lastOutTime = 0
    let timer

    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill('SIGTERM')
        setTimeout(() => child.kill('SIGKILL'), 3000).unref()
      }, timeoutMs)
      timer.unref()
    }

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString()
      if (collectOutput) {
        stdout += text
        if (stdout.length > 4 * 1024 * 1024) {
          child.kill('SIGKILL')
          reject(new Error('Media probe output exceeded its limit.'))
          return
        }
      }
      progressBuffer += text
      const lines = progressBuffer.split(/\r?\n/)
      progressBuffer = lines.pop() || ''
      for (const line of lines) {
        if (line.startsWith('out_time_ms=')) {
          const next = Number(line.slice('out_time_ms='.length))
          if (Number.isFinite(next)) lastOutTime = next
        } else if (line === 'progress=continue' || line === 'progress=end') {
          if (duration > 0 && onProgress) onProgress(Math.min(0.99, lastOutTime / (duration * 1_000_000)))
        }
      }
    })

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-6000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0) return resolve({ stdout, stderr })
      const timeoutNote = signal === 'SIGTERM' || signal === 'SIGKILL' ? ' (processing timed out or was stopped)' : ''
      reject(new Error((stderr.trim() || `${command} exited with code ${code}`) + timeoutNote))
    })
  })
}

async function probeVideo(filePath) {
  const { stdout } = await runProcess(FFPROBE, [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath,
  ], { timeoutMs: 30000, collectOutput: true })
  const metadata = JSON.parse(stdout)
  const video = (metadata.streams || []).find((stream) => stream.codec_type === 'video')
  if (!video) throw new Error('The uploaded file does not contain a video stream.')
  return { metadata, video }
}

function scaleFilter(width, height) {
  return `scale=w='min(${width},iw)':h='min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`
}

async function updateJob(jobId, values) {
  await db.update(videoJobs).set({ ...values, updatedAt: new Date() }).where(eq(videoJobs.id, jobId))
}

async function encodeFile(inputPath, outputPath, format, profile, duration, onProgress) {
  const common = [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a?', '-vf', scaleFilter(profile.width, profile.height),
    '-c:a', format === 'webm' ? 'libopus' : 'aac',
  ]
  const videoArgs = format === 'webm'
    ? ['-c:v', 'libvpx-vp9', '-crf', String(profile.crf + 7), '-b:v', '0', '-deadline', 'good', '-cpu-used', '4']
    : ['-c:v', 'libx264', '-preset', profile.preset, '-crf', String(profile.crf), '-movflags', '+faststart']
  const args = [...common, ...videoArgs, '-b:a', '128k', '-progress', 'pipe:1', '-nostats', outputPath]
  await runProcess(FFMPEG, args, { timeoutMs: 45 * 60 * 1000, duration, onProgress })
}

async function createThumbnail(inputPath, outputPath, duration) {
  const seek = Math.max(0, Math.min(2, duration ? duration / 10 : 0))
  await runProcess(FFMPEG, [
    '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(seek), '-i', inputPath,
    '-frames:v', '1', '-vf', scaleFilter(640, 360), '-q:v', '3', outputPath,
  ], { timeoutMs: 60000 })
}

async function encodeAdaptive(inputPath, outputDir, sourceHeight, duration, profile, onProgress) {
  const requested = [1080, 720, 480]
  const heights = requested.filter((height) => height <= sourceHeight)
  if (!heights.length) heights.push(Math.max(144, Math.floor(sourceHeight / 2) * 2))

  for (let index = 0; index < heights.length; index += 1) {
    const height = heights[index]
    const width = height >= 1080 ? 1920 : Math.round(height * 16 / 9)
    const playlist = `${height}p.m3u8`
    const segment = `${height}p-%05d.ts`
    const completedWeight = index / heights.length
    await runProcess(FFMPEG, [
      '-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath,
      '-map', '0:v:0', '-map', '0:a?', '-vf', scaleFilter(width, height),
      '-c:v', 'libx264', '-preset', profile.preset, '-crf', String(profile.crf), '-c:a', 'aac', '-b:a', '128k',
      '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', path.join(outputDir, segment), '-progress', 'pipe:1', '-nostats',
      path.join(outputDir, playlist),
    ], {
      timeoutMs: 45 * 60 * 1000,
      duration,
      onProgress: (fraction) => onProgress((completedWeight + fraction / heights.length) * 0.9),
    })
  }

  const masterLines = ['#EXTM3U', '#EXT-X-VERSION:3']
  heights.forEach((height) => {
    const bandwidth = height >= 1080 ? 5000000 : height >= 720 ? 2800000 : 1200000
    masterLines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth}`, `${height}p.m3u8`)
  })
  const masterPath = path.join(outputDir, 'master.m3u8')
  await fsp.writeFile(masterPath, `${masterLines.join('\n')}\n`)
  return masterPath
}

async function uploadOutputFiles(jobId, outputDir, filenames, progressStart = 82, progressEnd = 98) {
  const assets = []
  for (let index = 0; index < filenames.length; index += 1) {
    const filename = filenames[index]
    const filePath = path.join(outputDir, filename)
    const stat = await fsp.stat(filePath)
    const contentType = filename.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
      : filename.endsWith('.ts') ? 'video/mp2t'
        : filename.endsWith('.jpg') ? 'image/jpeg'
          : filename.endsWith('.webm') ? 'video/webm' : 'video/mp4'
    const pathname = `video-jobs/${jobId}/output/${filename}`
    await putFile(pathname, filePath, contentType)
    assets.push({ filename, pathname, contentType, sizeBytes: stat.size })
    const progress = progressStart + Math.round(((index + 1) / filenames.length) * (progressEnd - progressStart))
    await updateJob(jobId, { progress })
  }
  return assets
}

async function processJob(job) {
  const jobId = job.id
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), `frame-${jobId}-`))
  const extension = path.extname(job.original_filename).toLowerCase() || '.bin'
  const inputPath = path.join(tempDir, `source${extension}`)
  const outputDir = path.join(tempDir, 'output')
  await fsp.mkdir(outputDir)

  try {
    const source = await getPrivateBlob(job.source_blob_path)
    if (!source) throw new Error('The source video could not be found in private storage.')
    await new Promise((resolve, reject) => {
      const file = fs.createWriteStream(inputPath, { flags: 'wx' })
      pipeline(Readable.fromWeb(source.stream), file).then(resolve, reject)
    })

    await updateJob(jobId, { progress: 4 })
    const { metadata, video } = await probeVideo(inputPath)
    const duration = Number(metadata.format?.duration) || 0
    const sourceMetadata = {
      durationSeconds: duration,
      width: video.width || null,
      height: video.height || null,
      videoCodec: video.codec_name || null,
      audioCodec: (metadata.streams || []).find((stream) => stream.codec_type === 'audio')?.codec_name || null,
      sizeBytes: Number(metadata.format?.size) || Number(job.settings?.sizeBytes) || 0,
      container: metadata.format?.format_name || null,
    }
    await updateJob(jobId, { sourceMetadata, progress: 8 })

    const thumbnailPath = path.join(outputDir, 'thumbnail.jpg')
    await createThumbnail(inputPath, thumbnailPath, duration)
    await updateJob(jobId, { progress: 12 })

    const profile = profiles[job.settings?.profile] || profiles.balanced
    const format = job.settings?.format || 'mp4'
    let primaryFilename

    if (format === 'hls') {
      await encodeAdaptive(inputPath, outputDir, Number(video.height) || 720, duration, profile, (fraction) => {
        void updateJob(jobId, { progress: Math.min(80, 12 + Math.round(fraction * 68)) })
      })
      primaryFilename = 'master.m3u8'
    } else {
      primaryFilename = `output.${format}`
      await encodeFile(inputPath, path.join(outputDir, primaryFilename), format, profile, duration, (fraction) => {
        void updateJob(jobId, { progress: Math.min(80, 12 + Math.round(fraction * 68)) })
      })
    }

    const filenames = (await fsp.readdir(outputDir)).filter((filename) => {
      return filename === 'thumbnail.jpg' || filename === primaryFilename || /^\d+p(?:-\d{5}\.ts|\.m3u8)$/.test(filename)
    }).sort((left, right) => {
      if (left === 'thumbnail.jpg') return -1
      if (right === 'thumbnail.jpg') return 1
      if (left === primaryFilename) return -1
      if (right === primaryFilename) return 1
      return left.localeCompare(right)
    })
    const outputAssets = await uploadOutputFiles(jobId, outputDir, filenames)
    await updateJob(jobId, {
      outputAssets,
      status: 'completed',
      progress: 100,
      errorMessage: null,
      completedAt: new Date(),
    })
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true })
  }
}

async function claimNextJob() {
  const result = await db.execute(sql`
    WITH candidate AS (
      SELECT id FROM video_jobs
      WHERE status = 'queued'
      ORDER BY created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE video_jobs
    SET status = 'processing', progress = 1, started_at = now(), updated_at = now(), error_message = NULL
    WHERE id = (SELECT id FROM candidate)
    RETURNING *
  `)
  return result.rows?.[0] || null
}

async function pollQueue() {
  if (polling) return
  polling = true
  try {
    const job = await claimNextJob()
    if (job) {
      try {
        await processJob(job)
      } catch (error) {
        console.error(`[video-worker] Job ${job.id} failed:`, error.message)
        await updateJob(job.id, {
          status: 'failed',
          errorMessage: String(error.message || 'Video processing failed').slice(0, 1000),
          completedAt: new Date(),
        })
      }
    }
  } catch (error) {
    console.error('[video-worker] Queue poll failed:', error.message)
  } finally {
    polling = false
    setTimeout(pollQueue, 1500).unref()
  }
}

async function startProcessingWorker() {
  if (workerStarted) return
  workerStarted = true
  try {
    await db.update(videoJobs)
      .set({ status: 'queued', progress: 0, updatedAt: new Date(), startedAt: null })
      .where(eq(videoJobs.status, 'processing'))
  } catch (error) {
    console.error('[video-worker] Startup recovery deferred:', error.message)
  }
  void pollQueue()
}

module.exports = { startProcessingWorker }
