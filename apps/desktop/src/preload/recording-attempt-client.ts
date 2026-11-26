import type { RecordingAttemptsPublicApi } from '@music-bridge/contracts'

/** 只绑定本次窗口加载的工作库；执行请求不排队、不自动重试或重放。 */
export function createRecordingAttemptClient(invoke: (channel: string, value?: unknown) => Promise<unknown>, isReady: () => boolean = () => true): RecordingAttemptsPublicApi {
  const failure = () => new Error('[OUTBOX_SCOPE_MISMATCH] 工作库身份未获确认，请重新加载录音窗口。')
  let confirmed: Promise<string> | undefined, flight: Promise<string> | undefined
  const getScope = (): Promise<string> => {
    if (confirmed) return confirmed
    if (flight) return flight
    let received: Promise<unknown>
    try { received = Promise.resolve(invoke('commandOutbox:context')) } catch { received = Promise.reject(failure()) }
    const attempt: Promise<string> = received.then(value => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw failure()
      const record = value as Record<string, unknown>
      if (Object.keys(record).length !== 1 || typeof record.datasetId !== 'string' || record.datasetId.length !== 36
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(record.datasetId)) throw failure()
      return record.datasetId
    }).catch(() => { throw failure() }).then(datasetId => {
      confirmed = attempt
      return datasetId
    }).finally(() => { if (flight === attempt) flight = undefined })
    flight = attempt
    void attempt.catch(() => undefined)
    return attempt
  }
  void getScope()
  async function send<T>(name: 'list' | 'get' | 'receipt' | 'begin' | 'confirm' | 'beginSide' | 'stop', payload: unknown): Promise<T> {
    if (!isReady()) throw new Error('[NOT_READY] 应用正在准备，请稍后操作。')
    const captured = structuredClone(payload)
    return await invoke(`recordingAttempts:${name}`, { datasetId: await getScope(), payload: captured }) as T
  }
  return {
    getRecordingAttemptReceipt: request => send('receipt', request),
    listRecordingAttempts: request => send('list', request),
    getRecordingAttempt: attemptId => send('get', { attemptId }),
    beginRecordingAttempt: request => send('begin', request),
    confirmRecordingAttempt: request => send('confirm', request),
    beginRecordingAttemptSide: request => send('beginSide', request),
    stopRecordingAttempt: request => send('stop', request),
  }
}
