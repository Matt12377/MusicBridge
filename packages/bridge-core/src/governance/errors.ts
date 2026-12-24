import type { IpcFailure } from '@music-bridge/contracts';

export type LibraryGovernanceErrorCode = Extract<
  IpcFailure['error']['code'],
  'INVALID_IPC_REQUEST' | 'INVENTORY_CONFLICT' | 'INVENTORY_UNAVAILABLE'
>;

/**
 * 面向用户的受控曲库治理错误（如源文件写入开关未开启、源文件当前不可访问、参数校验不通过）。
 * 经由 IPC 失败投影层透传给界面，避免被吞成泛化的 `[INTERNAL_ERROR] Core request failed`。
 * 注意：禁止在 message 中拼入内部路径、凭据或原始错误栈。
 */
export class LibraryGovernanceError extends Error {
  readonly code: LibraryGovernanceErrorCode;

  constructor(code: LibraryGovernanceErrorCode, message: string) {
    super(message);
    this.name = 'LibraryGovernanceError';
    this.code = code;
  }
}
