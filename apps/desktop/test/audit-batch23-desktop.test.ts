import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createRecordingAttemptClient } from '../src/preload/recording-attempt-client.js'
import { createRecordingDeviceClient } from '../src/preload/recording-device-client.js'
import { createRecordingPrintClient } from '../src/preload/recording-print-client.js'
import { createRecordingReplicaClient } from '../src/preload/recording-replica-client.js'
import { createRecordingRecordClient } from '../src/preload/recording-record-client.js'

test('5 个录音 preload 客户端：冷启首次 context 失败后后续显式调用可恢复，成功后永久固定 datasetId', async () => {
  const datasetA = randomUUID()
  const datasetB = randomUUID()
  const recordingId = randomUUID()
  const names = ['attempt', 'device', 'print', 'replica', 'record'] as const

  for (const name of names) {
    let contextCalls = 0
    const seenDatasets: string[] = []
    const invoke = async (channel: string, payload?: unknown) => {
      if (channel === 'commandOutbox:context') {
        contextCalls += 1
        if (contextCalls === 1) throw new Error('core not ready yet')
        if (contextCalls === 2) return { datasetId: datasetA }
        return { datasetId: datasetB }
      }
      seenDatasets.push((payload as { datasetId: string }).datasetId)
      return { ok: true }
    }
    const client = name === 'attempt' ? createRecordingAttemptClient(invoke)
      : name === 'device' ? createRecordingDeviceClient(invoke)
        : name === 'print' ? createRecordingPrintClient(invoke)
          : name === 'replica' ? createRecordingReplicaClient(invoke)
            : createRecordingRecordClient(invoke)
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(contextCalls, 1, `${name}: startup probe fires once`)

    const callOnce = async () => {
      if (name === 'attempt') return (client as ReturnType<typeof createRecordingAttemptClient>).listRecordingAttempts({ page: { offset: 0, limit: 10 } })
      if (name === 'device') return (client as ReturnType<typeof createRecordingDeviceClient>).listRecordingDeviceCandidates()
      if (name === 'print') return (client as ReturnType<typeof createRecordingPrintClient>).listRecordingPrints({ recordingId, page: { offset: 0, limit: 10 } })
      if (name === 'replica') return (client as ReturnType<typeof createRecordingReplicaClient>).getRecordingReplicaStatus()
      return (client as ReturnType<typeof createRecordingRecordClient>).listRecordingRecords({ page: { offset: 0, limit: 10 } })
    }

    await callOnce()
    await callOnce()
    assert.equal(contextCalls, 2, `${name}: recovers on explicit call then pins forever`)
    assert.deepEqual(seenDatasets, [datasetA, datasetA], `${name}: never switches dataset after pin`)
  }
})
