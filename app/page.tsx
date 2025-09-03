import WaveformToMp3 from "@/components/waveform-to-mp3"

export default function Page() {
  return (
    <main className="mx-auto max-w-3xl px-4 py-12">
      <header className="mb-8">
        <h1 className="text-3xl font-semibold text-balance">Waveform Image → MP3</h1>
        <p className="text-muted-foreground mt-2">
          Upload a waveform image, preview it, and convert its shape into an MP3.
        </p>
      </header>
      <WaveformToMp3 />
    </main>
  )
}
