import type { SensorChange, SensorSubtype } from './sensors.js'
import { isRecord } from './accessory-helpers.js'
import { AUDIO_TYPE_TO_SUBTYPE, OBJECT_TYPE_TO_SUBTYPE, SENSOR_DESCRIPTORS } from './sensors.js'

export type { SensorChange, SensorSubtype } from './sensors.js'

/**
 * A motion or object sensor stuck on forever is a bad UX, so non-safety events
 * carry a deadline. Two minutes is generous — real motion events routinely run
 * for a minute — but bounded. Life-safety alarms (smoke and CO) opt out via
 * `SENSOR_DESCRIPTORS[subtype].failsafe === false` and remain active until the
 * Console reports that the event has ended.
 */
const FAILSAFE_MS = 120_000

/**
 * All three smart-detect channels can fire for one person walking past, so they
 * map to the same per-type subtypes. Sensors are keyed on detection type, never
 * on which channel reported it — otherwise one person triggers three times.
 */
const SMART_DETECT_EVENTS = new Set(['smartDetectZone', 'smartDetectLine', 'smartDetectLoiterZone'])

type EventPhase = 'start' | 'end' | 'momentary'

interface RoutedEvent {
  eventId: string
  deviceId: string
  subtypes: SensorSubtype[]
  phase: EventPhase
  stateless: boolean
}

interface ActiveEvent {
  deviceId: string
  subtypes: SensorSubtype[]
  timer?: ReturnType<typeof setTimeout>
}

export interface EventPipelineOptions {
  /**
   * Decides whether a Protect device ID belongs to an exposed Bridged Accessory.
   * Evaluated before tracking or arming failsafe timers so unexposed devices
   * never accumulate entries or leak timers.
   */
  isTrackedDevice: (deviceId: string) => boolean
  /**
   * Called synchronously on `ingest()`, `clearAll()`, and failsafe timer expiry
   * whenever one or more sensor transitions occur. Never invoked with an empty
   * batch. Exceptions thrown here are caught internally and forwarded to `onError`.
   */
  onChanges: (changes: readonly SensorChange[]) => void
  /** Optional error hook for exceptions thrown by `isTrackedDevice` or `onChanges`. */
  onError?: (error: unknown) => void
  /** Deadline after which an unended stateful event is cleared automatically. */
  failsafeMs?: number
}

function isFailsafeEvent(subtypes: readonly SensorSubtype[]): boolean {
  return subtypes.every(subtype => SENSOR_DESCRIPTORS[subtype].failsafe)
}

function collectSubtypes<T extends SensorSubtype>(
  item: Record<string, unknown>,
  lookup: ReadonlyMap<string, T>,
): T[] {
  const raw = item.smartDetectTypes
  if (!Array.isArray(raw))
    return []
  const out: T[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string')
      continue
    const subtype = lookup.get(entry)
    // An unknown type from a firmware update is dropped, never thrown.
    if (subtype && !out.includes(subtype))
      out.push(subtype)
  }
  return out
}

function routeFrame(frame: unknown): RoutedEvent | null {
  if (!isRecord(frame) || !isRecord(frame.item))
    return null

  const item = frame.item
  const eventId = item.id
  const deviceId = item.device
  const type = item.type
  if (typeof eventId !== 'string' || eventId === '' || typeof deviceId !== 'string' || deviceId === '' || typeof type !== 'string')
    return null

  let subtypes: SensorSubtype[]
  let stateless = false

  if (type === 'motion') {
    subtypes = ['motion']
  }
  else if (SMART_DETECT_EVENTS.has(type)) {
    // Protect emits classic `motion` events mainly for doorbells; other cameras
    // surface motion purely as smart-detect events. Leading with `'motion'`
    // ensures the generic Motion sensor — which drives HomeKit notifications,
    // automations, and HKSV3 recording — always fires alongside per-type sensors.
    subtypes = [
      'motion',
      ...collectSubtypes(item, OBJECT_TYPE_TO_SUBTYPE),
    ]
  }
  else if (type === 'smartAudioDetect') {
    subtypes = collectSubtypes(item, AUDIO_TYPE_TO_SUBTYPE)
  }
  else if (type === 'ring') {
    subtypes = ['ring']
    stateless = SENSOR_DESCRIPTORS.ring.stateless
  }
  else {
    return null
  }

  if (subtypes.length === 0)
    return null

  // `end` is absent on in-progress events on real hardware — never an explicit
  // null. Both absence and defensive `null` yield `false` here.
  const ended = typeof item.end === 'number'
  const phase: EventPhase = ended
    ? (frame.type === 'add'
        ? 'momentary'
        : 'end')
    : 'start'

  return {
    eventId,
    deviceId,
    subtypes,
    phase,
    stateless,
  }
}

/**
 * Deep in-process event pipeline collapsing WebSocket frame routing,
 * per-device exposure filtering, overlapping-event reference counting,
 * duplicate end-frame deduplication, and exception-safe failsafe dispatch.
 *
 * Hardware fact this class exists to survive: the Protect Console redelivers
 * the end frame for the same event ID (observed up to 3x with an identical
 * `end` timestamp). Ends are keyed by `eventId` and deleted on the first one
 * processed so redeliveries are no-ops and can never drive holder counts negative.
 */
export class EventPipeline {
  private readonly active = new Map<string, ActiveEvent>()
  private readonly holders = new Map<string, number>()
  /**
   * Non-failsafe (smoke/CO) event IDs already ended in this process, so Protect's
   * 2x–3x end-frame redeliveries remain no-ops even while allowing an unseen
   * post-restart end frame to clear a cached alarm once.
   */
  private readonly endedSafetyIds = new Set<string>()
  /**
   * Active safety-alarm sensor keys (`${deviceId}:${subtype}`) preserved across
   * an `events`-channel reconnect (`clearAll()`), so the next fresh Console
   * frame for that sensor re-emits `active: true` to clear `StatusFault`.
   */
  private readonly staleSafetyKeys = new Set<string>()
  private readonly isTrackedDevice: (deviceId: string) => boolean
  private readonly onChanges: (changes: readonly SensorChange[]) => void
  private readonly onError?: (error: unknown) => void
  private readonly failsafeMs: number
  private stopped = false

  constructor(options: EventPipelineOptions) {
    this.isTrackedDevice = options.isTrackedDevice
    this.onChanges = options.onChanges
    this.onError = options.onError
    this.failsafeMs = options.failsafeMs ?? FAILSAFE_MS
  }

  get activeCount(): number {
    return this.active.size
  }

  /**
   * Routes, filters, reference-counts, and dispatches a raw Protect event frame.
   * Never throws into the WebSocket message callback.
   */
  ingest(frame: unknown): void {
    if (this.stopped)
      return

    const routed = routeFrame(frame)
    if (!routed)
      return

    const tracked = this.checkTracked(routed.deviceId)
    if (!tracked) {
      // If a tracked device was removed mid-event, still release its active
      // entry and cancel its failsafe timer on `end`, without emitting changes.
      if (routed.phase === 'end' && this.active.has(routed.eventId))
        this.end(routed.eventId)
      return
    }

    this.dispatch(this.applyRouted(routed))
  }

  /**
   * Clears active failsafe (motion/object) events and dispatches their off
   * transitions. Called on `events`-channel `resyncRequired`: missed motion end
   * frames are never replayed, whereas life-safety smoke and CO alarms stay
   * active until the Console explicitly sends their end frame.
   */
  clearAll(): void {
    const changes: SensorChange[] = []
    for (const [eventId, entry] of [
      ...this.active.entries(),
    ]) {
      if (!isFailsafeEvent(entry.subtypes)) {
        for (const subtype of entry.subtypes)
          this.staleSafetyKeys.add(`${entry.deviceId}:${subtype}`)
        continue
      }
      changes.push(...this.end(eventId))
    }
    this.dispatch(changes)
  }

  /** Cancels every active failsafe timer and permanently ignores future frames. */
  stop(): void {
    this.stopped = true
    for (const entry of this.active.values()) {
      if (entry.timer)
        clearTimeout(entry.timer)
    }
    this.active.clear()
    this.holders.clear()
    this.endedSafetyIds.clear()
    this.staleSafetyKeys.clear()
  }

  private unheldSubtypes(deviceId: string, subtypes: readonly SensorSubtype[]): SensorSubtype[] {
    return subtypes.filter(
      subtype => (this.holders.get(`${deviceId}:${subtype}`) ?? 0) === 0,
    )
  }

  private refreshStaleSafety(deviceId: string, subtypes: readonly SensorSubtype[]): SensorChange[] {
    const refreshed: SensorChange[] = []
    for (const subtype of subtypes) {
      const key = `${deviceId}:${subtype}`
      if (this.staleSafetyKeys.delete(key))
        refreshed.push({ deviceId, subtype, active: true })
    }
    return refreshed
  }

  private applyRouted(routed: RoutedEvent): SensorChange[] {
    if (routed.stateless) {
      // A doorbell press has no duration in HomeKit: fire once on `start` or
      // `momentary`, store nothing, and ignore the late `end` frame (300+s later).
      return routed.phase === 'end'
        ? []
        : routed.subtypes.map(subtype => ({ deviceId: routed.deviceId, subtype, active: true }))
    }

    if (routed.phase === 'momentary') {
      // Too short to span two frames, yet must respect holder accounting: emit
      // an on/off pair only for subtypes not already held by another active event,
      // without allocating a failsafe timer.
      if (this.active.has(routed.eventId))
        return []
      if (!isFailsafeEvent(routed.subtypes))
        this.endedSafetyIds.add(routed.eventId)
      const unheld = this.unheldSubtypes(routed.deviceId, routed.subtypes)
      return [
        ...unheld.map(subtype => ({ deviceId: routed.deviceId, subtype, active: true })),
        ...unheld.map(subtype => ({ deviceId: routed.deviceId, subtype, active: false })),
      ]
    }

    if (routed.phase === 'start')
      return this.start(routed)

    if (isFailsafeEvent(routed.subtypes) || this.active.has(routed.eventId))
      return this.end(routed.eventId)

    // After a Homebridge restart, an in-progress smoke or CO alarm persisted in
    // HomeKit's cache is absent from `this.active`. Allow its first Console end
    // frame to clear any unheld safety subtype once, while deduplicating redeliveries.
    if (!this.endedSafetyIds.has(routed.eventId)) {
      this.endedSafetyIds.add(routed.eventId)
      return this.unheldSubtypes(routed.deviceId, routed.subtypes)
        .map(subtype => ({ deviceId: routed.deviceId, subtype, active: false }))
    }

    return []
  }

  private start(routed: RoutedEvent): SensorChange[] {
    if (this.active.has(routed.eventId))
      return this.refreshStaleSafety(routed.deviceId, routed.subtypes)

    let timer: ReturnType<typeof setTimeout> | undefined
    if (isFailsafeEvent(routed.subtypes)) {
      timer = setTimeout(() => {
        const changes = this.end(routed.eventId)
        if (this.checkTracked(routed.deviceId))
          this.dispatch(changes)
      }, this.failsafeMs)
      timer.unref?.()
    }

    this.active.set(routed.eventId, {
      deviceId: routed.deviceId,
      subtypes: routed.subtypes,
      timer,
    })

    const changes: SensorChange[] = []
    for (const subtype of routed.subtypes) {
      const key = `${routed.deviceId}:${subtype}`
      const next = (this.holders.get(key) ?? 0) + 1
      this.holders.set(key, next)
      const wasStale = this.staleSafetyKeys.delete(key)
      if (next === 1 || wasStale)
        changes.push({ deviceId: routed.deviceId, subtype, active: true })
    }
    return changes
  }

  private end(eventId: string): SensorChange[] {
    const entry = this.active.get(eventId)
    if (!entry)
      return []
    if (entry.timer)
      clearTimeout(entry.timer)
    this.active.delete(eventId)
    if (!isFailsafeEvent(entry.subtypes))
      this.endedSafetyIds.add(eventId)

    const changes: SensorChange[] = []
    for (const subtype of entry.subtypes) {
      const key = `${entry.deviceId}:${subtype}`
      const next = this.holders.get(key)! - 1
      const wasStale = this.staleSafetyKeys.delete(key)
      if (next <= 0) {
        this.holders.delete(key)
        changes.push({ deviceId: entry.deviceId, subtype, active: false })
      }
      else {
        this.holders.set(key, next)
        if (wasStale)
          changes.push({ deviceId: entry.deviceId, subtype, active: true })
      }
    }
    return changes
  }

  private checkTracked(deviceId: string): boolean {
    try {
      return this.isTrackedDevice(deviceId)
    }
    catch (error) {
      this.reportError(error)
      return false
    }
  }

  private dispatch(changes: SensorChange[]): void {
    if (changes.length === 0)
      return
    try {
      this.onChanges(changes)
    }
    catch (error) {
      this.reportError(error)
    }
  }

  private reportError(error: unknown): void {
    try {
      this.onError?.(error)
    }
    catch {
      // Last-resort guard: an error hook must never crash a timer or socket callback.
    }
  }
}
