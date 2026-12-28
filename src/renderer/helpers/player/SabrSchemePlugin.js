import { base64ToU8, concatenateChunks, EventEmitterLike, MAX_INT32_VALUE } from 'googlevideo/utils'
import { CompositeBuffer, UmpReader } from 'googlevideo/ump'
import {
  UMPPartId,
  VideoPlaybackAbrRequest,
  StreamProtectionStatus,
  SabrError,
  SabrRedirect,
  MediaHeader,
  SabrContextSendingPolicy,
  SabrContextUpdate,
  SabrContextWritePolicy,
  NextRequestPolicy,
  PlaybackCookie,
  ReloadPlaybackContext,
} from 'googlevideo/protos'
import shaka from 'shaka-player'

import { deepCopy } from '../utils'

const AbortableOperation = shaka.util.AbortableOperation
const ShakaError = shaka.util.Error

/**
 * @typedef OperationInputs
 * @type {object}
 * @property {string} uri
 * @property {shaka.extern.Request} request
 * @property {shaka.net.NetworkingEngine.RequestType} requestType
 * @property {shaka.extern.HeadersReceived} headersReceived
 * The following are calculated from above properties
 * @property {string} formatIdString
 * @property {boolean} isInit
 * @property {number} sequenceNumber
 */
/**
 * @typedef AbortStatus
 * @type {object}
 * @property {boolean} cancelled
 * @property {boolean} timedOut
 * @property {boolean} playerReloadRequested
 * @property {boolean} finished
 */
/**
 * @typedef CurrentState
 * @type {object}
 * @property {Map<string, Uint8Array>} initDataCache
 * @property {VideoPlaybackAbrRequest} abrRequest
 * @property {number} retries
 * @property {number} [maxRetries]
 * @property {AbortStatus} abortStatus
 * @property {AbortController} abortController
 * @property {SabrStreamState} sabrStreamState
 * @property {?TimeoutController} timeoutController
 * @property {?EventEmitterLike} eventEmitter
 * @property {number} cumulativeBackOffTimeMs
 * @property {number} cumulativeBackOffRequested
 * @property {number} cumulativeRetryDueToNextRequestPolicy
 */
/**
 * @typedef SabrStreamState
 * @type {object}
 * @property {string} sabrUrl
 * @property {Set<number>} activeSabrContextTypes
 * @property {Map<number, SabrContextUpdate>} sabrContexts
 * @property {?NextRequestPolicy} nextRequestPolicy
 * @property {number} backoffUntil
 * @property {boolean} playerReloadRequested
 * @property {number} requestNumber
 */
/**
 * @typedef TimeoutController
 * @type {object}
 * @property {() => void} resetTimeoutOnce
 * @property {() => void} clearTimeout
 */
/**
 * @typedef SabrStream
 * @type {object}
 * @property {(cb: ({backoffMs: number}) => void) => void} onBackoffRequested
 * @property {(cb: (terminal: boolean) => void) => void} onReloadOnce
 * @property {() => void | undefined} cleanup
 */

/**
 * @param {string} str
 */
function formatIdFromString(str) {
  const videoFormatIdParts = str.split('-')

  return {
    itag: parseInt(videoFormatIdParts[0]),
    lastModified: videoFormatIdParts[1],
    xtags: videoFormatIdParts[2]
  }
}

/**
 * @param {import('googlevideo/protos').FormatId} formatId
 * @param {shaka.extern.BufferedRange} buffered
 * @param {shaka.media.SegmentIndex} segmentIndex
 */
function createBufferedRange(formatId, buffered, segmentIndex) {
  // Shaka positions are zero-based. Both parsers use sq=position+1.
  // TimeRanges.end is exclusive. Snap sub-millisecond rounding at either
  // edge before selecting the first and last overlapping media sequences.
  const tolerance = Math.min(0.0005, (buffered.end - buffered.start) / 2)
  const first = segmentIndex.find(buffered.start + tolerance)
  const last = segmentIndex.find(buffered.end - tolerance)
  if (first == null || !(buffered.end > buffered.start)) return null

  return {
    formatId,
    startTimeMs: String(Math.round(buffered.start * 1000)),
    durationMs: String(Math.round((buffered.end - buffered.start) * 1000)),
    startSegmentIndex: first + 1,
    endSegmentIndex: last == null ? segmentIndex.getNumEvicted() + segmentIndex.getNumReferences() : last + 1,
  }
}

/**
 * Creates a bogus buffered range for a format. Used when we want to signal to the server to not send any
 * segments for this format.
 * @param {import('googlevideo/protos').FormatId} formatId - The format to create a full buffer range for.
 * @returns {import('googlevideo/protos').BufferedRange} A BufferedRange object indicating the entire format is buffered.
 */
function createFullBufferRange(formatId) {
  return {
    formatId: formatId,
    durationMs: MAX_INT32_VALUE,
    startTimeMs: '0',
    startSegmentIndex: parseInt(MAX_INT32_VALUE),
    endSegmentIndex: parseInt(MAX_INT32_VALUE),
    timeRange: {
      durationTicks: MAX_INT32_VALUE,
      startTicks: '0',
      timescale: 1000
    }
  }
}

/**
 * @param {shaka.Player} player
 * @param {shaka.extern.Manifest} manifest
 * @param {boolean} audioFormatsActive
 * @param {boolean} streamIsVideo - Fake audio bufferRange can be used
 * @param {boolean} streamIsAudio - Fake video bufferRange can be used
 * @param {import('googlevideo/protos').BufferedRange[]} bufferedRanges
 * @param {shaka.extern.Track} activeVariant
 */
function fillBufferedRanges(player, manifest, audioFormatsActive, streamIsVideo, streamIsAudio, bufferedRanges, activeVariant) {
  const bufferedInfo = player.getBufferedInfo()

  if (bufferedInfo.audio.length > 0 || bufferedInfo.video.length > 0) {
    let activeManifestVariant
    if (audioFormatsActive) {
      activeManifestVariant = manifest.variants.find((variant) => {
        return variant.audio.originalId === activeVariant.originalAudioId
      })
    } else {
      activeManifestVariant = manifest.variants.find((variant) => {
        return variant.audio.originalId === activeVariant.originalAudioId &&
          variant.video.originalId === activeVariant.originalVideoId
      })
    }

    const audioFormatId = formatIdFromString(activeVariant.originalAudioId)
    const audioSegmentIndex = activeManifestVariant.audio.segmentIndex

    if (streamIsVideo) {
      bufferedRanges.push(createFullBufferRange(audioFormatId))
    } else {
      for (const buffered of bufferedInfo.audio) {
        const range = createBufferedRange(audioFormatId, buffered, audioSegmentIndex)
        if (range) bufferedRanges.push(range)
      }
    }

    // Lazily initialize these variables as video data won't exist for audio-only playback
    let videoFormatId
    let videoSegmentIndex

    if (streamIsAudio && bufferedInfo.video.length > 0) {
      videoFormatId = formatIdFromString(activeVariant.originalVideoId)
      bufferedRanges.push(createFullBufferRange(videoFormatId))
    } else {
      for (const buffered of bufferedInfo.video) {
        if (!videoFormatId) {
          videoFormatId = formatIdFromString(activeVariant.originalVideoId)
        }

        if (!videoSegmentIndex) {
          videoSegmentIndex = activeManifestVariant.video.segmentIndex
        }

        const range = createBufferedRange(videoFormatId, buffered, videoSegmentIndex)
        if (range) bufferedRanges.push(range)
      }
    }
  }
}

/**
 * @param {string} uri
 * @param {shaka.extern.Request} request
 * @param {Uint8Array} data
 * @returns {shaka.util.AbortableOperation<shaka.extern.Response>}
 */
function createCacheResponse(uri, request, data) {
  return AbortableOperation.completed({
    data,
    fromCache: true,
    headers: {},
    originalRequest: request,
    originalUri: uri,
    uri
  })
}

/**
 * @param {shaka.util.Error.Code} code
 * @param {...any} args
 */
function createRecoverableNetworkError(code, ...args) {
  return new ShakaError(ShakaError.Severity.RECOVERABLE, ShakaError.Category.NETWORK, code, ...args)
}

/**
 * @param {SabrStreamState} sabrStreamState
 */
function prepareSabrContexts(sabrStreamState) {
  /** @type {SabrContextUpdate[]} */
  const sabrContexts = []
  /** @type {number[]} */
  const unsentSabrContexts = []

  for (const ctxUpdate of sabrStreamState.sabrContexts.values()) {
    if (sabrStreamState.activeSabrContextTypes.has(ctxUpdate.type)) {
      sabrContexts.push(ctxUpdate)
    } else {
      unsentSabrContexts.push(ctxUpdate.type)
    }
  }

  return { sabrContexts, unsentSabrContexts }
}

/**
 * @template T
 * @param {import('googlevideo/shared-types').Part} part
 * @param {{ decode: (data: Uint8Array) => T }} decoder
 * @returns {T | undefined}
 */
function decodePart(part, decoder) {
  if (!part.data.chunks.length) return undefined

  try {
    const chunk = part.data.chunks.length === 1 ? part.data.chunks[0] : concatenateChunks(part.data.chunks)
    return decoder.decode(chunk)
  } catch {
    return undefined
  }
}

/**
 * @param {(args: void) => void} callback
 * @param {number} timeoutMs
 * @return TimeoutController
 */
function createTimeoutController(callback, timeoutMs) {
  return {
    _timeout: setTimeout(callback, timeoutMs),
    _resetCount: 0,
    resetTimeoutOnce() {
      if (this._resetCount > 0) return

      this.clearTimeout()
      this._timeout = setTimeout(callback, timeoutMs)
      this._resetCount++
    },
    clearTimeout() {
      clearTimeout(this._timeout)
    },
  }
}

/**
 * One reload per stream, even when the audio and video requests overlap.
 * @param {CurrentState} state
 * @param {'backoff-count'|'backoff-time'|'policy-limit'|'provider'|'denied'|'upstream-error'|'provider-limit'} reason
 */
function requestReload(state, reason) {
  if (state.abortController.signal.aborted || state.sabrStreamState.playerReloadRequested) return
  state.sabrStreamState.playerReloadRequested = true
  if (process.env.IS_ANDROID && process.env.FT_SABR_DIAGNOSTICS) {
    // Opt-in test builds only. Keep a short, volatile list of reason codes
    // and numbers. Never expose URLs, response data or playback identifiers.
    const history = window.ftSabrReloads ??= []
    history.push({
      reason,
      atMs: Math.round(performance.now()),
      segmentMs: Number(state.abrRequest.clientAbrState?.playerTimeMs),
      waits: state.cumulativeBackOffRequested,
      waitMs: state.cumulativeBackOffTimeMs,
      retries: state.cumulativeRetryDueToNextRequestPolicy
    })
    if (history.length > 16) history.shift()
  }
  state.abortController.abort()
  state.eventEmitter.emit('reload', reason === 'denied' || reason === 'upstream-error' || reason === 'provider-limit')
}

/**
 * Policy-only responses can arrive in a tight loop on Android. Allow two
 * prompt retries, then pace this segment independently of the other track.
 * @param {number} retries
 */
function policyRetryDelay(retries) {
  return retries < 3 ? 0 : Math.min(1500, 250 * 2 ** (retries - 3))
}

/** @param {AbortSignal} signal @param {number} delay */
function waitForRetry(signal, delay) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, delay)
    function cancel() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

/**
 * UmpReader.read() can return undefined for both an empty tail and a
 * partial header. Keep the full tail until the header AND payload fit.
 * @param {CompositeBuffer} buffer
 * @param {Parameters<UmpReader['read']>[0]} accept
 */
function readCompleteParts(buffer, accept) {
  while (buffer.getLength()) {
    const reader = new UmpReader(buffer)
    const [type, offset] = reader.readVarInt(0)
    if (type < 0) break
    const [size, start] = reader.readVarInt(offset)
    if (size < 0) break
    if (size > 32 * 1024 * 1024) throw new RangeError('Oversized UMP part')
    if (!buffer.canReadBytes(start, size)) break
    const { extractedBuffer: data, remainingBuffer } = buffer.split(start).remainingBuffer.split(size)
    accept({ type, size, data })
    buffer = remainingBuffer
  }
  return buffer
}

/**
 * @param {OperationInputs} operationInputs - readonly
 * @param {CurrentState} currentState - can be updated
 */
async function doRequest(
  operationInputs,
  currentState,
) {
  let response
  let chunkedDataBuffer = new CompositeBuffer()
  /** @type {Uint8Array[]} */
  const responseDataChunks = []
  let segmentComplete = false
  let shouldRetry = false
  let shouldRetryDueToNextRequestPolicy = false

  let denied = false
  let upstreamError = false
  let providerReload = false
  const trace = process.env.IS_ANDROID && process.env.FT_SABR_DIAGNOSTICS
    ? {
        audio: currentState.abrRequest.clientAbrState.enabledTrackTypesBitfield === 1,
        seq: operationInputs.isInit ? 0 : operationInputs.sequenceNumber,
        headers: 0,
        matches: 0,
        lastSeq: null,
        selected: false,
        protection: null,
      }
    : null

  if (currentState.sabrStreamState.playerReloadRequested) {
    // Multiple requests might be issued at the same time, other requests should abort themselves once reload requested
    throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
  }

  try {
    const retries = currentState.cumulativeRetryDueToNextRequestPolicy
    const stream = currentState.sabrStreamState
    const signal = currentState.abortController.signal
    if (retries >= (process.env.IS_ANDROID ? 16 : 100)) {
      requestReload(currentState, 'policy-limit')
    } else if (process.env.IS_ANDROID && retries >= 3 && stream.backoffUntil <= performance.now()) {
      // Local pacing never consumes the provider wait budget.
      await waitForRetry(signal, policyRetryDelay(retries))
    }

    // A parallel response may extend the shared deadline during either wait.
    // Recheck after every wakeup and charge only each outstanding interval.
    while (!stream.playerReloadRequested && !signal.aborted) {
      const delay = Math.ceil(stream.backoffUntil - performance.now())
      if (delay <= 0) break

      currentState.eventEmitter.emit('backoff-requested', { backoffMs: delay })
      await waitForRetry(signal, delay)
      currentState.timeoutController?.resetTimeoutOnce()
      currentState.cumulativeBackOffTimeMs += delay
      currentState.cumulativeBackOffRequested += 1
      const timeoutMs = operationInputs.request.retryParameters.timeout
      if (currentState.cumulativeBackOffRequested >= 3) {
        requestReload(currentState, 'backoff-count')
      } else if (timeoutMs > 0 && timeoutMs <= currentState.cumulativeBackOffTimeMs + delay) {
        requestReload(currentState, 'backoff-time')
      }
    }
    if (stream.playerReloadRequested || signal.aborted) {
      throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
    }

    // Snapshot the shared playback policy and contexts together, after all
    // waits. No await between the final deadline check and dispatch.
    const { sabrContexts, unsentSabrContexts } = prepareSabrContexts(stream)
    const context = currentState.abrRequest.streamerContext
    context.sabrContexts = sabrContexts
    context.unsentSabrContexts = unsentSabrContexts
    const cookie = stream.nextRequestPolicy?.playbackCookie
    context.playbackCookie = cookie ? PlaybackCookie.encode(cookie).finish() : undefined

    const sabrURL = new URL(stream.sabrUrl)
    sabrURL.searchParams.set('rn', String(stream.requestNumber++))
    response = await fetch(sabrURL.toString(), {
      body: VideoPlaybackAbrRequest.encode(currentState.abrRequest).finish(),
      method: 'POST',
      headers: {
        'content-type': 'application/x-protobuf',
        'accept-encoding': 'identity',
        accept: 'application/vnd.yt-ump',
      },
      signal,
    })

    operationInputs.headersReceived({})

    const { itag, lastModified, xtags } = formatIdFromString(operationInputs.formatIdString)
    let mediaHeaderId

    denied = [401, 403, 429].includes(response.status)
    const reader = denied ? null : response.body?.getReader()
    let readObj = reader ? await reader.read() : { done: true }

    while (!readObj.done && !currentState.abortStatus.finished) {
      chunkedDataBuffer.append(readObj.value)
      chunkedDataBuffer = readCompleteParts(chunkedDataBuffer, (part) => {
        switch (part.type) {
          case UMPPartId.STREAM_PROTECTION_STATUS: {
            const streamProtectionStatus = decodePart(part, StreamProtectionStatus)
            if (!streamProtectionStatus) break

            // The protobuf decoder also returns zero for an absent maxRetries.
            // Only a positive value is an explicit ceiling. Never raise it.
            if (streamProtectionStatus.maxRetries > 0) {
              currentState.maxRetries = Math.min(currentState.maxRetries ?? Infinity, streamProtectionStatus.maxRetries)
            }
            if (trace) trace.protection = streamProtectionStatus.status
            if (streamProtectionStatus.status === 3) denied = true
            break
          }
          case UMPPartId.SABR_ERROR: {
            const sabrError = decodePart(part, SabrError)
            if (!sabrError) break

            upstreamError = true
            break
          }
          case UMPPartId.SABR_REDIRECT: {
            const sabrRedirect = decodePart(part, SabrRedirect)
            if (!sabrRedirect?.url) break

            currentState.sabrStreamState.sabrUrl = sabrRedirect.url
            shouldRetry = true
            break
          }
          case UMPPartId.MEDIA_HEADER: {
            if (mediaHeaderId === undefined) {
              const mediaHeader = decodePart(part, MediaHeader)
              if (!mediaHeader) break

              if (trace) trace.headers++
              if (
                mediaHeader.formatId?.itag === itag &&
                mediaHeader.formatId.lastModified === lastModified &&
                mediaHeader.formatId.xtags === xtags
              ) {
                if (trace) {
                  trace.matches++
                  trace.lastSeq = mediaHeader.sequenceNumber
                }
                if (operationInputs.isInit && mediaHeader.isInitSeg) {
                  mediaHeaderId = mediaHeader.headerId
                } else if (!operationInputs.isInit && mediaHeader.sequenceNumber === operationInputs.sequenceNumber) {
                  mediaHeaderId = mediaHeader.headerId
                }
              }
              if (trace) trace.selected = mediaHeaderId !== undefined
            }

            break
          }
          case UMPPartId.MEDIA: {
            if (part.size > 1 && mediaHeaderId === part.data.getUint8(0)) {
              responseDataChunks.push(...part.data.split(1).remainingBuffer.chunks)
            }
            break
          }
          case UMPPartId.MEDIA_END: {
            if (part.size > 0 && mediaHeaderId === part.data.getUint8(0)) {
              segmentComplete = true
              currentState.abortStatus.finished = true
              currentState.abortController.abort()
            }
            break
          }
          case UMPPartId.NEXT_REQUEST_POLICY: {
            const policy = decodePart(part, NextRequestPolicy)
            if (!policy || policy.backoffTimeMs < 0) break

            shouldRetry = true
            shouldRetryDueToNextRequestPolicy = true
            stream.nextRequestPolicy = policy
            stream.backoffUntil = Math.max(stream.backoffUntil, performance.now() + policy.backoffTimeMs)
            if (trace) {
              trace.backoffMs = policy.backoffTimeMs
              trace.minReadaheadMs = trace.audio ? policy.minAudioReadaheadMs : policy.minVideoReadaheadMs
              trace.targetReadaheadMs = trace.audio ? policy.targetAudioReadaheadMs : policy.targetVideoReadaheadMs
              trace.maxTimeSinceLastRequestMs = policy.maxTimeSinceLastRequestMs
            }
            break
          }
          case UMPPartId.FORMAT_INITIALIZATION_METADATA: {
            break
          }
          case UMPPartId.SABR_CONTEXT_UPDATE: {
            const sabrContextUpdate = decodePart(part, SabrContextUpdate)
            if (!sabrContextUpdate) break

            if (sabrContextUpdate.type !== undefined && sabrContextUpdate.value?.length) {
              if (
                sabrContextUpdate.writePolicy === SabrContextWritePolicy.KEEP_EXISTING &&
                currentState.sabrStreamState.sabrContexts.has(sabrContextUpdate.type)
              ) {
                break
              }

              currentState.sabrStreamState.sabrContexts.set(sabrContextUpdate.type, sabrContextUpdate)

              if (sabrContextUpdate.sendByDefault) {
                currentState.sabrStreamState.activeSabrContextTypes.add(sabrContextUpdate.type)
              }
            }
            break
          }
          case UMPPartId.SABR_CONTEXT_SENDING_POLICY: {
            const sabrContextSendingPolicy = decodePart(part, SabrContextSendingPolicy)
            if (!sabrContextSendingPolicy) break

            for (const startPolicy of sabrContextSendingPolicy.startPolicy) {
              if (!currentState.sabrStreamState.activeSabrContextTypes.has(startPolicy)) {
                currentState.sabrStreamState.activeSabrContextTypes.add(startPolicy)
              }
            }

            for (const stopPolicy of sabrContextSendingPolicy.stopPolicy) {
              if (currentState.sabrStreamState.activeSabrContextTypes.has(stopPolicy)) {
                currentState.sabrStreamState.activeSabrContextTypes.delete(stopPolicy)
              }
            }

            for (const discardPolicy of sabrContextSendingPolicy.discardPolicy) {
              if (currentState.sabrStreamState.sabrContexts.has(discardPolicy)) {
                currentState.sabrStreamState.sabrContexts.delete(discardPolicy)
              }
            }
            break
          }
          case UMPPartId.RELOAD_PLAYER_RESPONSE: {
            const reloadPlaybackContext = decodePart(part, ReloadPlaybackContext)
            if (!reloadPlaybackContext) break

            providerReload = true
            break
          }
          default: {
            break
          }
        }
      })

      if (!currentState.abortStatus.finished) {
        readObj = await reader.read()
      }
    }
  } catch (error) {
    if (currentState.abortStatus.cancelled || currentState.sabrStreamState.playerReloadRequested) {
      throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
    } else if (currentState.abortStatus.timedOut) {
      throw createRecoverableNetworkError(ShakaError.Code.TIMEOUT, operationInputs.uri, operationInputs.requestType)
    } else if (!currentState.abortStatus.finished) {
      throw createRecoverableNetworkError(ShakaError.Code.HTTP_ERROR, operationInputs.uri, error, operationInputs.requestType)
    }
  }

  if (currentState.abortStatus.cancelled) {
    throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
  } else if (currentState.abortStatus.timedOut) {
    throw createRecoverableNetworkError(ShakaError.Code.TIMEOUT, operationInputs.uri, operationInputs.requestType)
  }

  const complete = responseDataChunks.length > 0 && segmentComplete
  const truncated = !segmentComplete && chunkedDataBuffer.getLength() > 0
  if (trace) {
    // A short numeric trace in diagnostic builds only. Never retain UMP
    // contents, server strings, URLs, playback IDs or request configuration.
    const recent = window.ftSabrParts ??= []
    recent.push({
      ...trace,
      atMs: Math.round(performance.now()),
      http: response.status,
      policy: shouldRetryDueToNextRequestPolicy,
      retries: currentState.retries,
      maxRetries: currentState.maxRetries ?? null,
      denied,
      upstreamError,
      providerReload,
      truncated,
      data: responseDataChunks.length > 0,
      complete
    })
    if (recent.length > 32) recent.shift()
  }

  if (complete) {
    const data = /** @__NOINLINE__ */ concatenateChunks(responseDataChunks)

    if (operationInputs.isInit) {
      currentState.initDataCache.set(operationInputs.formatIdString, data)
    }

    /** @type {shaka.extern.Response} */
    return {
      uri: operationInputs.uri,
      originalUri: operationInputs.uri,
      data,
      status: response.status,
      headers: {},
      fromCache: false,
      originalRequest: operationInputs.request,
    }
  } else if (denied || upstreamError || providerReload) {
    // A provider failure can accompany NEXT_REQUEST_POLICY. Never issue
    // another request for this stream just because a policy was present.
    requestReload(currentState, denied ? 'denied' : upstreamError ? 'upstream-error' : 'provider')
    throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
  } else if (currentState.maxRetries !== undefined && currentState.retries >= currentState.maxRetries) {
    // A fresh automatic player would silently start the provider budget over.
    requestReload(currentState, 'provider-limit')
    throw createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, operationInputs.uri, operationInputs.requestType)
  } else if (truncated) {
    throw createRecoverableNetworkError(ShakaError.Code.HTTP_ERROR, operationInputs.uri,
      new Error('Truncated UMP response'), operationInputs.requestType)
  } else if (shouldRetry) {
    if (shouldRetryDueToNextRequestPolicy) {
      currentState.cumulativeRetryDueToNextRequestPolicy += 1
    }
    currentState.retries += 1
    return doRequest(operationInputs, currentState)
  } else if (responseDataChunks.length > 0 && !segmentComplete) {
    throw createRecoverableNetworkError(
      ShakaError.Code.HTTP_ERROR,
      operationInputs.uri,
      new Error('Incomplete segment, missing MEDIA_END part'),
      operationInputs.requestType,
    )
  } else if (response.status === 200) {
    throw createRecoverableNetworkError(
      ShakaError.Code.HTTP_ERROR,
      operationInputs.uri,
      new Error('Empty response, this should not happen'),
      operationInputs.requestType,
    )
  } else {
    const severity = response.status === 401 || response.status === 403
      ? ShakaError.Severity.CRITICAL
      : ShakaError.Severity.RECOVERABLE

    throw new ShakaError(
      severity,
      ShakaError.Category.NETWORK,
      ShakaError.Code.BAD_HTTP_STATUS,
      operationInputs.uri,
      response.status,
      '',
      {},
      operationInputs.requestType,
      operationInputs.uri,
    )
  }
}

/**
 * @param {import('../../views/Watch/Watch').SabrData} sabrData
 * @param {() => shaka.Player} getPlayer
 * @param {() => shaka.extern.Manifest} getManifest
 * @param {import('vue').ComputedRef<number>} playerWidth
 * @param {import('vue').ComputedRef<number>} playerHeight
 * @return SabrStream
 */
export function setupSabrScheme(sabrData, getPlayer, getManifest, playerWidth, playerHeight) {
  const eventEmitter = new EventEmitterLike()
  /** @type {Set<() => void>} */
  const pendingStops = new Set()
  let disposed = false

  /**
   * Caches the init data until the video ends
   * that way changing qualities and between audio and DASH
   * doesn't have to fetch the init data and segment index again
   * @type {Map<string, Uint8Array>}
   */
  const initDataCache = new Map()

  const poToken = base64ToU8(sabrData.poToken)
  const videoPlaybackUstreamerConfig = base64ToU8(sabrData.ustreamerConfig)
  const clientInfo = deepCopy(sabrData.clientInfo)

  /** @type {SabrStreamState} */
  const sabrStreamState = {
    sabrUrl: sabrData.url,
    activeSabrContextTypes: new Set(),
    sabrContexts: new Map(),
    nextRequestPolicy: undefined,
    backoffUntil: 0,
    playerReloadRequested: false,
    requestNumber: 0,
  }

  shaka.net.NetworkingEngine.registerScheme('sabr', (uri, request, requestType, _progressUpdated, headersReceived, _config) => {
    // lazily fetch it as the variable is only set after setupSabrScheme is called
    // but it will definitely exist when we receive a request here.
    const player = getPlayer()
    if (player == null) {
      // This is true during reload, returning a promise to suppress error
      return new AbortableOperation(Promise.resolve())
    }
    const isAudioOnly = player.isAudioOnly()

    const url = new URL(request.uris[0])

    const isInit = url.searchParams.has('init')
    const formatIdString = url.searchParams.get('formatId')

    if (isInit && initDataCache.has(formatIdString)) {
      return /** @__NOINLINE__ */ createCacheResponse(uri, request, initDataCache.get(formatIdString))
    }

    const variantTracks = player.getVariantTracks()
    const activeVariant = variantTracks.find(track => track.active)

    const streamIsAudio = url.pathname === 'audio'
    const streamIsVideo = url.pathname === 'video'

    let audioFormatId
    let videoFormatId

    if (streamIsAudio) {
      audioFormatId = formatIdFromString(formatIdString)

      if (isAudioOnly) {
        // We need to specify a video format even for audio only otherwise we get an error response
        videoFormatId = formatIdFromString(url.searchParams.get('videoFormatId'))
      } else {
        videoFormatId = formatIdFromString((activeVariant ?? variantTracks[0]).originalVideoId)
      }
    } else if (streamIsVideo) {
      videoFormatId = formatIdFromString(formatIdString)

      // for the first fetching of the initial data there won't be an active variant
      // (shaka-player only sets it to active after it has fetched the init/segment data)
      if (activeVariant) {
        audioFormatId = formatIdFromString(activeVariant.originalAudioId)
      } else {
        const candidates = variantTracks.filter((track) => track.audioRoles.includes('main'))

        const probableAudioFormat = candidates.reduce((previous, current) => {
          return current.audioBandwidth >= previous.audioBandwidth ? current : previous
        }, candidates[0])

        audioFormatId = formatIdFromString(probableAudioFormat.originalAudioId)
      }
    }

    /** @type {import('googlevideo/protos').BufferedRange[]} */
    const bufferedRanges = []

    if (!isInit && activeVariant) {
      /** @__NOINLINE__ */ fillBufferedRanges(player, getManifest(), isAudioOnly, streamIsVideo, streamIsAudio, bufferedRanges, activeVariant)
    }

    let playerTimeMs = '0'

    if (url.searchParams.has('startTimeMs')) {
      playerTimeMs = url.searchParams.get('startTimeMs')
    }

    const drcEnabled = url.searchParams.has('drc') || !!(activeVariant && activeVariant.audioRoles.includes('drc'))
    const enableVoiceBoost = url.searchParams.has('vb') || !!(activeVariant && activeVariant.audioRoles.includes('vb'))

    const resolution = streamIsVideo ? parseInt(url.searchParams.get('resolution')) : undefined

    /** @type {VideoPlaybackAbrRequest} */
    const requestData = {
      clientAbrState: {
        bandwidthEstimate: String(Math.round(player.getStats().estimatedBandwidth)),
        timeSinceLastManualFormatSelectionMs: streamIsVideo ? '0' : undefined,
        stickyResolution: resolution,
        lastManualSelectedResolution: resolution,
        playbackRate: player.getPlaybackRate(),
        enabledTrackTypesBitfield: streamIsAudio ? 1 : 0,
        drcEnabled,
        enableVoiceBoost,
        playerTimeMs,
        clientViewportWidth: playerWidth.value,
        clientViewportHeight: playerHeight.value,
        clientViewportIsFlexible: false
      },
      preferredAudioFormatIds: [audioFormatId],
      preferredVideoFormatIds: [videoFormatId],
      preferredSubtitleFormatIds: [],
      selectedFormatIds: isInit ? [] : [audioFormatId, videoFormatId],
      bufferedRanges,
      streamerContext: {
        poToken,
        clientInfo,
        sabrContexts: [],
        unsentSabrContexts: [],
      },
      field1000: [],
      videoPlaybackUstreamerConfig,
    }

    const sequenceNumber = parseInt(url.searchParams.get('sq'))

    /**
     * Stores whatever state that should be updated across the whole "session"
     * @type {OperationInputs}
     */
    const opInputs = {
      uri,
      request,
      requestType,
      headersReceived,

      formatIdString,
      isInit,
      sequenceNumber,
    }

    const abortController = new AbortController()

    /**
     * Stores whatever state that should be updated across the whole "session"
     * @type {AbortStatus}
     */
    const abortStatus = {
      cancelled: false,
      timedOut: false,
      finished: false,
    }

    const timeoutMs = request.retryParameters.timeout
    let timeoutController = null
    if (timeoutMs) {
      timeoutController = createTimeoutController(() => {
        abortStatus.timedOut = true
        abortController.abort()
      }, timeoutMs)
    }

    /**
     * Stores whatever state that should be updated across the whole "session"
     * @type {CurrentState}
     */
    const currentState = {
      initDataCache,
      abrRequest: requestData,
      retries: 0,
      abortStatus: abortStatus,
      abortController,
      sabrStreamState,
      timeoutController,
      eventEmitter,
      cumulativeBackOffTimeMs: 0,
      cumulativeBackOffRequested: 0,
      cumulativeRetryDueToNextRequestPolicy: 0,
    }

    // Shaka immediately schedules another segment on OPERATION_ABORTED.
    // Watch already received the single reload event, but can still be
    // draining its buffer or waiting for Play. Keep the failed operation
    // pending until Shaka cancels it (seek/destroy) or the stream closes.
    /** @type {(() => void) | undefined} */
    let stop
    const pendingRequest = doRequest(opInputs, currentState).catch(error => {
      if (!sabrStreamState.playerReloadRequested || abortStatus.cancelled || disposed) throw error
      timeoutController?.clearTimeout()
      return new Promise((_resolve, reject) => {
        const cancel = () => {
          pendingStops.delete(cancel)
          reject(createRecoverableNetworkError(ShakaError.Code.OPERATION_ABORTED, uri, requestType))
        }
        stop = cancel
        pendingStops.add(cancel)
      })
    })

    const op = new AbortableOperation(pendingRequest, () => {
      abortStatus.cancelled = true
      abortController.abort()
      stop?.()
      return Promise.resolve()
    })

    if (timeoutController) {
      op.finally(() => {
        timeoutController.clearTimeout()
      })
    }

    return op
  })

  const cleanup = () => {
    if (disposed) return
    disposed = true
    for (const stop of pendingStops) stop()
    shaka.net.NetworkingEngine.unregisterScheme('sabr')
    initDataCache.clear()
  }

  return {
    onBackoffRequested(callback) {
      eventEmitter.on('backoff-requested', callback)
    },
    onReloadOnce(callback) {
      eventEmitter.once('reload', callback)
    },
    cleanup,
  }
}
