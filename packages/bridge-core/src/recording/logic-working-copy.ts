import { isRecordingDsd64, RECORDING_PCM_24_96_STEREO, type ExecutionFormat, type SourceTechnical } from '@music-bridge/contracts';

/** 这是 Logic 的编辑副本规格，没有设备或正式输出许可。 */
export const logicDsdWorkingFormat: ExecutionFormat = {
  ...RECORDING_PCM_24_96_STEREO, outputBackend: { id: 'logic-working-copy', version: '1' },
  outputProfileVersion: '14936cf1-dd52-416f-b125-3766f4bbff33',
};

export function logicWorkingExtension(technical: SourceTechnical): string | undefined {
  if (isRecordingDsd64(technical)) return 'wav';
  const container = technical.container.toLowerCase();
  if (/wav|wave/u.test(container)) return 'wav';
  if (container.includes('aiff')) return 'aiff';
  if (container.includes('flac')) return 'flac';
  return undefined;
}
