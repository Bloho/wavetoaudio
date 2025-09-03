"use client"

import type React from "react"
import { useCallback, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"

type SampleRate = 8000 | 16000 | 22050 | 44100 | 48000

function resampleLinear(src: Float32Array, newLength: number): Float32Array {
  const dst = new Float32Array(newLength)
  const scale = (src.length - 1) / Math.max(1, newLength - 1)
  for (let i = 0; i < newLength; i++) {
    const pos = i * scale
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = src[idx]
    const b = src[Math.min(idx + 1, src.length - 1)]
    dst[i] = a + (b - a) * frac
  }
  return dst
}

function smooth(data: Float32Array, windowSize = 9): Float32Array {
  const half = Math.max(1, Math.floor(windowSize / 2))
  const out = new Float32Array(data.length)
  for (let i = 0; i < data.length; i++) {
    let sum = 0
    let count = 0
    for (let k = -half; k <= half; k++) {
      const j = i + k
      if (j >= 0 && j < data.length) {
        sum += data[j]
        count++
      }
    }
    out[i] = sum / (count || 1)
  }
  return out
}

function normalize(data: Float32Array, targetPeak = 0.95): Float32Array {
  let peak = 0
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]))
  if (peak < 1e-6) return data.slice()
  const g = targetPeak / peak
  const out = new Float32Array(data.length)
  for (let i = 0; i < data.length; i++) {
    const v = data[i] * g
    out[i] = Math.max(-1, Math.min(1, v))
  }
  return out
}

async function extractWaveformFromImage(
  img: HTMLImageElement,
  targetWidth = 2048,
  targetHeight = 256,
): Promise<Float32Array> {
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) throw new Error("Canvas 2D context not available")

  canvas.width = Math.min(targetWidth, Math.max(256, img.naturalWidth || img.width))
  canvas.height = targetHeight

  // Scale to width, keep aspect; center vertically
  const scale = canvas.width / (img.naturalWidth || img.width)
  const drawHeight = Math.max(1, Math.round((img.naturalHeight || img.height) * scale))
  ctx.fillStyle = "white"
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const yOff = Math.floor((canvas.height - drawHeight) / 2)
  ctx.drawImage(img, 0, yOff, canvas.width, drawHeight)

  const w = canvas.width
  const h = canvas.height
  const midY = (h - 1) / 2

  // Decide polarity (bright waveform on dark bg vs dark waveform on light bg)
  const sample = ctx.getImageData(0, 0, Math.min(200, w), Math.min(200, h))
  let lumSum = 0
  for (let i = 0; i < sample.data.length; i += 4) {
    const r = sample.data[i] / 255
    const g = sample.data[i + 1] / 255
    const b = sample.data[i + 2] / 255
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    lumSum += lum
  }
  const avgLum = lumSum / (sample.data.length / 4 || 1)
  const brightWaveOnDarkBg = avgLum < 0.45

  const amps = new Float32Array(w)
  for (let x = 0; x < w; x++) {
    const col = ctx.getImageData(x, 0, 1, h).data
    let sumW = 0
    let sumY = 0
    for (let y = 0; y < h; y++) {
      const i = y * 4
      const r = col[i] / 255
      const g = col[i + 1] / 255
      const b = col[i + 2] / 255
      const a = col[i + 3] / 255
      if (a < 0.05) continue
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
      const wgt = brightWaveOnDarkBg ? lum : 1 - lum
      if (wgt > 0.02) {
        sumW += wgt
        sumY += y * wgt
      }
    }
    const centerY = sumW > 0 ? sumY / sumW : midY
    const amp = (midY - centerY) / midY
    amps[x] = Math.max(-1, Math.min(1, amp))
  }

  return normalize(smooth(amps, 9), 0.95)
}

// Load ESM or CJS build of lamejs
async function loadLameModule(): Promise<any> {
  // Try resolving ESM or CJS shapes
  const mod: any = await import("lamejs")
  const lame = mod?.default ?? mod
  if (!lame?.Mp3Encoder) {
    throw new Error("Failed to load lamejs Mp3Encoder")
  }
  return lame
}

// Load UMD build from CDN as a safe fallback when bundlers break internal globals like MPEGMode
async function loadLameFromCdn(): Promise<any> {
  return await new Promise((resolve, reject) => {
    // If already loaded, reuse
    if ((window as any).lamejs?.Mp3Encoder) return resolve((window as any).lamejs)
    const script = document.createElement("script")
    script.src = "https://unpkg.com/lamejs@1.2.1/lame.min.js"
    script.async = true
    script.crossOrigin = "anonymous"
    script.onload = () => {
      const lame = (window as any).lamejs
      if (lame?.Mp3Encoder) resolve(lame)
      else reject(new Error("Failed to initialize lamejs from CDN"))
    }
    script.onerror = () => reject(new Error("Failed to load lamejs from CDN"))
    document.head.appendChild(script)
  })
}

async function encodeMp3Mono(samples: Float32Array, sampleRate: number, bitrateKbps = 128): Promise<Blob> {
  // Convert to 16-bit PCM
  const pcm = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    let s = samples[i]
    if (s > 1) s = 1
    if (s < -1) s = -1
    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff
  }

  const blockSize = 1152
  const chunks: Uint8Array[] = []

  const doEncode = (Lame: any) => {
    const encoder = new Lame.Mp3Encoder(1, sampleRate, bitrateKbps)
    for (let i = 0; i < pcm.length; i += blockSize) {
      const slice = pcm.subarray(i, Math.min(i + blockSize, pcm.length))
      const mp3buf = encoder.encodeBuffer(slice)
      if (mp3buf?.length > 0) chunks.push(new Uint8Array(mp3buf))
    }
    const end = encoder.flush()
    if (end?.length > 0) chunks.push(new Uint8Array(end))
  }

  try {
    const lame = await loadLameModule()
    doEncode(lame)
  } catch (e: any) {
    // If module import path fails at runtime or MPEGMode is not present inside bundle, fallback to CDN UMD build
    const msg = String(e?.message || e)
    if (/MPEGMode/i.test(msg) || /Mp3Encoder/.test(msg) || /lamejs/i.test(msg)) {
      const lame = await loadLameFromCdn()
      doEncode(lame)
    } else {
      throw e
    }
  }

  return new Blob(chunks, { type: "audio/mpeg" })
}

export default function WaveformToMp3() {
  const [imageUrl, setImageUrl] = useState<string | null>(null)
  const [duration, setDuration] = useState<number>(2.0)
  const [sampleRate, setSampleRate] = useState<SampleRate>(44100)
  const [processing, setProcessing] = useState(false)
  const [progress, setProgress] = useState<string>("")
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const audioRef = useRef<HTMLAudioElement>(null)

  const onFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setError(null)
    setAudioUrl(null)
    const f = e.target.files?.[0]
    if (!f) {
      setImageUrl(null)
      return
    }
    if (!f.type.startsWith("image/")) {
      setError("Please select an image file.")
      return
    }
    const url = URL.createObjectURL(f)
    setImageUrl(url)
  }, [])

  const canConvert = useMemo(() => !!imageUrl && !processing, [imageUrl, processing])

  const handleConvert = useCallback(async () => {
    if (!imageUrl) return
    setProcessing(true)
    setError(null)
    setProgress("Loading image...")

    try {
      const img = new Image()
      img.crossOrigin = "anonymous"
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve()
        img.onerror = () => reject(new Error("Failed to load image"))
        img.src = imageUrl
      })

      setProgress("Extracting waveform...")
      const shape = await extractWaveformFromImage(img, 2048, 256)

      setProgress("Resampling to duration...")
      const totalSamples = Math.max(1, Math.floor(duration * sampleRate))
      const resampled = resampleLinear(shape, totalSamples)

      setProgress("Encoding MP3...")
      const blob = await encodeMp3Mono(resampled, sampleRate, 128)
      const url = URL.createObjectURL(blob)
      setAudioUrl(url)
      setProgress("Done")
      setTimeout(() => audioRef.current?.load(), 0)
    } catch (e: any) {
      console.error("[v0] Conversion error:", e)
      setError(e?.message || "Conversion failed. Try a different image.")
    } finally {
      setProcessing(false)
      setTimeout(() => setProgress(""), 800)
    }
  }, [imageUrl, sampleRate, duration])

  const download = useCallback(() => {
    if (!audioUrl) return
    const a = document.createElement("a")
    a.href = audioUrl
    a.download = "waveform.mp3"
    document.body.appendChild(a)
    a.click()
    a.remove()
  }, [audioUrl])

  return (
    <section className="rounded-lg border bg-card p-6">
      <div className="flex flex-col gap-6">
        <div className="flex flex-col gap-3">
          <label htmlFor="wf-file" className="text-sm font-medium">
            Upload waveform image
          </label>
          <input
            id="wf-file"
            type="file"
            accept="image/*"
            onChange={onFileChange}
            className="block w-full cursor-pointer rounded-md border px-3 py-2 text-sm"
            aria-describedby="wf-file-help"
          />
          <p id="wf-file-help" className="text-muted-foreground text-xs">
            Best with a clear waveform line on a contrasting background.
          </p>
        </div>

        {imageUrl && (
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">Preview</span>
            <div className="rounded-md border bg-background p-3">
              <img
                src={imageUrl || "/placeholder.svg?height=200&width=400&query=waveform%20preview"}
                alt="Uploaded waveform preview"
                className="mx-auto max-h-64 w-auto"
              />
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="flex flex-col gap-2">
            <label htmlFor="duration" className="text-sm font-medium">
              Duration: {duration.toFixed(1)}s
            </label>
            <input
              id="duration"
              type="range"
              min={0.5}
              max={10}
              step={0.1}
              value={duration}
              onChange={(e) => setDuration(Number.parseFloat(e.target.value))}
            />
            <p className="text-muted-foreground text-xs">0.5s – 10s</p>
          </div>

          <div className="flex flex-col gap-2">
            <label htmlFor="samplerate" className="text-sm font-medium">
              Sample rate
            </label>
            <select
              id="samplerate"
              value={sampleRate}
              onChange={(e) => setSampleRate(Number.parseInt(e.target.value, 10) as SampleRate)}
              className="rounded-md border px-3 py-2 text-sm"
            >
              <option value={8000}>8000 Hz</option>
              <option value={16000}>16000 Hz</option>
              <option value={22050}>22050 Hz</option>
              <option value={44100}>44100 Hz</option>
              <option value={48000}>48000 Hz</option>
            </select>
          </div>

          <div className="flex items-end">
            <Button onClick={handleConvert} disabled={!canConvert} className="w-full">
              {processing ? "Converting..." : "Convert to MP3"}
            </Button>
          </div>
        </div>

        {(audioUrl || processing || error) && (
          <div className="rounded-md border p-4">
            {processing && <p className="text-sm">Status: {progress || "Working..."}</p>}
            {error && <p className="text-sm text-red-600">Error: {error}</p>}
            {audioUrl && (
              <div className="flex flex-col gap-3">
                <audio ref={audioRef} controls className="w-full">
                  <source src={audioUrl} type="audio/mpeg" />
                  Your browser does not support the audio element.
                </audio>
                <div className="flex gap-2">
                  <Button variant="secondary" onClick={download}>
                    Download MP3
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}

        <footer className="text-muted-foreground text-xs">
          This reconstructs audio from the visible waveform shape; results depend on image quality and contrast.
        </footer>
      </div>
    </section>
  )
}
