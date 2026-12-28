/**
 * Record capabilities only. Never retain a format, URL or request value.
 * @param {import('youtubei.js').YT.VideoInfo['streaming_data']} streams
 * @param {(mimeType: string) => boolean} canPlay
 */
export function streamAvailability(streams, canPlay) {
  const adaptive = streams?.adaptive_formats ?? []
  const combined = streams?.formats ?? []
  return {
    audio: adaptive.some(format => format.has_audio && !!format.url),
    video: adaptive.some(format => format.has_video && !!format.url),
    audioOnly: adaptive.some(format => format.has_audio && !format.has_video && !!format.url && canPlay(format.mime_type)),
    progressive: combined.some(format => format.has_audio && format.has_video && !!format.freeTubeUrl && canPlay(format.mime_type)),
    dashManifest: !!streams?.dash_manifest_url,
    hlsManifest: !!streams?.hls_manifest_url
  }
}
