import {
  isAcousticsCommandPayload,
  mobileCanonicalJson,
  MOBILE_CODEC_LIMITS,
  parseMobileJson,
  type AcousticsAuditionArm,
  type AcousticsAuditionPreference,
  type AcousticsConfirmPointRequest,
  type AcousticsRemoteChallengeAckRequest,
  type AcousticsSnapshot,
  type AcousticsStartReverificationRequest,
  type AcousticsStopRequest,
  type MobileHeaderPairs,
  type MobileJsonValue,
} from '@music-bridge/contracts';
import { MobileServiceError, type MobileAuthService } from '../../../../packages/bridge-core/src/mobile/types.js';

export interface MobileAcousticsBackend {
  dispatch(input: {
    method: string;
    path: string;
    query: MobileHeaderPairs;
    headers: MobileHeaderPairs;
    body: Uint8Array;
    remoteAddress: string;
    accessToken: string | null;
    signal: AbortSignal;
  }): Promise<{ status: number; headers: MobileHeaderPairs; body: Uint8Array; beforeSend?: () => Promise<void> }>;
}

export interface MobileAcousticsPort {
  getSnapshot(): Promise<AcousticsSnapshot | null>;
  remoteChallengeAck(request: AcousticsRemoteChallengeAckRequest): Promise<AcousticsSnapshot>;
  confirmPoint(request: AcousticsConfirmPointRequest): Promise<AcousticsSnapshot>;
  stop(request: AcousticsStopRequest): Promise<AcousticsSnapshot>;
  switchAuditionArm(arm: AcousticsAuditionArm): Promise<AcousticsSnapshot>;
  recordAuditionPreference(preference: AcousticsAuditionPreference, note?: string): Promise<AcousticsSnapshot>;
  startReverification(request: AcousticsStartReverificationRequest): Promise<AcousticsSnapshot>;
  renewRemoteControl(generation: number, deviceId: string): Promise<AcousticsSnapshot>;
}

const STATE_PATH = '/mobile/v1/acoustics/state';
const ACK_PATH = '/mobile/v1/acoustics/ack';
const CONFIRM_POINT_PATH = '/mobile/v1/acoustics/confirm-point';
const STOP_PATH = '/mobile/v1/acoustics/stop';
const AUDITION_SWITCH_PATH = '/mobile/v1/acoustics/audition/switch';
const AUDITION_PREF_PATH = '/mobile/v1/acoustics/audition/preference';
const REVERIFY_PATH = '/mobile/v1/acoustics/reverify';
const RENEW_PATH = '/mobile/v1/acoustics/renew';

export function isMobileAcousticsRequest(method: string, pathname: string): boolean {
  if (method === 'GET' && pathname === STATE_PATH) return true;
  if (
    method === 'POST' &&
    (pathname === ACK_PATH ||
      pathname === CONFIRM_POINT_PATH ||
      pathname === STOP_PATH ||
      pathname === AUDITION_SWITCH_PATH ||
      pathname === AUDITION_PREF_PATH ||
      pathname === REVERIFY_PATH ||
      pathname === RENEW_PATH)
  ) {
    return true;
  }
  return false;
}

/**
 * §9.3 Remote LAN boundary: Active measurement/audition control is allowed ONLY from local LAN
 * (RFC1918 or loopback for local loopback harness). Tailscale CGNAT (100.64.0.0/10) & public IPs are REJECTED.
 */
export function isStrictLanClientIp(ip: string): boolean {
  const normalized = ip.replace(/^::ffff:/u, '').trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(normalized);
  if (!match) return false;
  const [a, b, c, d] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b! >= 16 && b! <= 31) return true;
  return false;
}

function encodeJsonReply(
  status: number,
  value: MobileJsonValue,
): { status: number; headers: MobileHeaderPairs; body: Uint8Array } {
  const bytes = new TextEncoder().encode(mobileCanonicalJson(value));
  return {
    status,
    headers: [
      ['Content-Type', 'application/json; charset=utf-8'],
      ['Content-Length', String(bytes.byteLength)],
    ],
    body: bytes,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

/**
 * Sanitizes AcousticsSnapshot for iPhone companion remote:
 * - Zero local filesystem paths
 * - Zero sealed holdout disclosure (sealed holdout role masked as 'listening_point')
 * - No Mac-only adoption actions
 */
export function buildMobileAcousticsStateView(
  snapshot: AcousticsSnapshot | null,
  principalDeviceId: string,
  isLanClient: boolean,
) {
  if (!snapshot) {
    return {
      available: false,
      lanControlAllowed: isLanClient,
      isAuthorizedController: false,
      sessionState: 'draft',
      sessionRevision: 0,
      roomName: null,
      outputDeviceName: null,
      outputPathKind: null,
      sampleRateHz: null,
      remoteControl: {
        active: false,
        authorizedDeviceId: null,
        authorizedDeviceName: null,
        generation: 0,
        expiresAtIso: null,
        remainingSec: 0,
        challengeNonce: null,
        keepScreenAwake: false,
        shortDisconnectActive: false,
      },
      activePlan: null,
      activePermit: null,
      audition: null,
      latestCandidate: null,
      latestReverification: null,
      activeBinding: null,
      stopConfirmationStatus: 'idle',
      lastError: null,
    };
  }

  const activeRoom = snapshot.rooms.find((r) => r.roomId === snapshot.activeRoomId) ?? null;
  const isAuthorizedController =
    snapshot.remoteControl.active && snapshot.remoteControl.authorizedDeviceId === principalDeviceId;
  const latestCandidate = snapshot.candidates.length > 0 ? snapshot.candidates[snapshot.candidates.length - 1]! : null;
  const latestReverification =
    snapshot.reverifications.length > 0 ? snapshot.reverifications[snapshot.reverifications.length - 1]! : null;
  const activeBinding = snapshot.activePath
    ? snapshot.bindings.find((b) => b.outputZoneId === snapshot.activePath?.outputZoneId) ?? null
    : snapshot.bindings[snapshot.bindings.length - 1] ?? null;

  const plan = snapshot.activePlan;
  const nextPendingIndex = plan
    ? Math.max(
        0,
        plan.positions.findIndex((p) => !p.items.every((it) => it.status === 'completed')),
      )
    : 0;
  const maxCutDb = latestCandidate
    ? Math.max(
        0,
        ...[...latestCandidate.leftBands, ...latestCandidate.rightBands].map((b) => Math.abs(Math.min(0, b.gainDb))),
      )
    : 0;

  return {
    available: Boolean(snapshot.engineAvailable),
    lanControlAllowed: isLanClient,
    isAuthorizedController,
    sessionState: snapshot.sessionState,
    sessionRevision: snapshot.sessionRevision,
    roomName: activeRoom?.name ?? null,
    outputDeviceName: snapshot.activePath?.outputDeviceName ?? null,
    outputPathKind: snapshot.activePath?.outputPathKind ?? null,
    sampleRateHz: snapshot.activePath?.sampleRateHz ?? null,
    remoteControl: {
      active: snapshot.remoteControl.active,
      authorizedDeviceId: snapshot.remoteControl.authorizedDeviceId,
      authorizedDeviceName: snapshot.remoteControl.authorizedDeviceName,
      generation: snapshot.remoteControl.generation,
      expiresAtIso: snapshot.remoteControl.expiresAtIso,
      remainingSec: snapshot.remoteControl.remainingSec,
      challengeNonce: isAuthorizedController ? snapshot.remoteControl.challengeNonce : null,
      keepScreenAwake: isAuthorizedController && snapshot.remoteControl.keepScreenAwake,
      shortDisconnectActive: snapshot.remoteControl.shortDisconnectActive,
    },
    activePlan: plan
      ? {
          planId: plan.planId,
          template: plan.template,
          purpose: plan.purpose,
          sweepTier: plan.sweepTier,
          levelDbfs: plan.levelDbfs,
          currentIndex: nextPendingIndex,
          positions: plan.positions.map((p) => {
            const completed = p.items.length > 0 && p.items.every((it) => it.status === 'completed');
            const running = p.items.some((it) => it.status === 'running');
            const failed = p.items.some((it) => it.status === 'failed');
            const status = completed ? 'completed' : running ? 'running' : failed ? 'failed' : 'pending';
            const isSweetSpot = p.role === 'sweet_spot';
            return {
              positionId: p.positionId,
              label: p.label,
              // Mask sealed holdout role so remote client never sees which point is held out!
              role: p.sealed && p.role === 'holdout' ? 'listening_point' : p.role,
              prompt: `坐标偏移 (${p.xCm}cm, ${p.yCm}cm, ${p.zCm}cm)${isSweetSpot ? ' · 主听音位压轴，测完请保留支架原位不动' : ''}`,
              status,
              isSweetSpot,
              leaveStandInPlaceAfter: isSweetSpot && p.orderIndex === plan.positions.length - 1,
            };
          }),
        }
      : null,
    activePermit: snapshot.activePermit
      ? {
          permitGeneration: snapshot.activePermit.permitGeneration,
          positionId: snapshot.activePermit.positionId,
          expiresAtIso: snapshot.activePermit.expiresAtIso,
          completedCount: snapshot.activePermit.completedCount,
          totalCount: snapshot.activePermit.totalCount,
        }
      : null,
    audition: snapshot.audition
      ? {
          auditionId: snapshot.audition.auditionId,
          active: snapshot.audition.active,
          candidateId: snapshot.audition.candidateId,
          activeArm: snapshot.audition.activeArm,
          switchState: snapshot.audition.switchState,
          sourceTrackTitle: snapshot.audition.sourceTrackTitle,
          loudnessMatched: snapshot.audition.loudnessMatched,
          loudnessDifferenceLu: snapshot.audition.loudnessDifferenceLu,
          truePeakUncorrectedDbtp: snapshot.audition.truePeakUncorrectedDbtp,
          truePeakCandidateDbtp: snapshot.audition.truePeakCandidateDbtp,
          preference: snapshot.audition.preference,
          note: snapshot.audition.note,
        }
      : null,
    latestCandidate: latestCandidate
      ? {
          candidateId: latestCandidate.candidateId,
          orientation: latestCandidate.orientation,
          strengthPercent: latestCandidate.strengthPercent,
          leftBandCount: latestCandidate.leftBands.length,
          rightBandCount: latestCandidate.rightBands.length,
          maxCutDb,
          summaryText: latestCandidate.summaryText,
        }
      : null,
    latestReverification: latestReverification
      ? {
          reportId: latestReverification.reportId,
          scope: latestReverification.scope,
          verdict: latestReverification.verdict,
          rmsImprovementDb: latestReverification.rmsImprovementDb,
          medianResidualDb: latestReverification.medianResidualDb,
          executionMatched: latestReverification.executionMatched,
          acousticImproved: latestReverification.acousticImproved,
          failureReasons: latestReverification.failureReasons,
        }
      : null,
    activeBinding: activeBinding
      ? {
          bindingId: activeBinding.bindingId,
          outputDeviceName: activeBinding.outputDeviceName,
          verifiedScope: activeBinding.verifiedScope,
          bypassed: activeBinding.bypassed,
          adoptedAt: activeBinding.adoptedAt,
        }
      : null,
    stopConfirmationStatus: snapshot.stopConfirmationStatus,
    lastError: snapshot.lastError
      ? {
          code: snapshot.lastError.code,
          message: snapshot.lastError.message,
          allowedNextActions: snapshot.lastError.allowedNextActions,
        }
      : null,
  };
}

export function createMobileAcousticsBackend(options: {
  auth: MobileAuthService;
  port: MobileAcousticsPort;
  assertCurrent(): void;
}): MobileAcousticsBackend {
  return {
    async dispatch(input) {
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');
      if (!input.accessToken) throw new MobileServiceError(401, 'UNAUTHORIZED');
      const principal = await options.auth.authenticate(input.accessToken);
      options.assertCurrent();
      if (input.signal.aborted) throw new MobileServiceError(503, 'BUSY');

      const isLan = isStrictLanClientIp(input.remoteAddress);

      if (input.method === 'GET' && input.path === STATE_PATH) {
        const snap = await options.port.getSnapshot();
        return encodeJsonReply(
          200,
          buildMobileAcousticsStateView(snap, principal.deviceId, isLan) as unknown as MobileJsonValue,
        );
      }

      // Emergency stop is highest priority — allowed from any authenticated paired device (even if lease expired/Tailscale).
      if (input.method === 'POST' && input.path === STOP_PATH) {
        let reason = 'mobile_emergency_stop';
        let onsiteConfirmedSilent = false;
        if (input.body.byteLength > 0) {
          const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
          if (parsed.ok && isPlainRecord(parsed.value)) {
            if (typeof parsed.value.reason === 'string' && parsed.value.reason.length <= 240) {
              reason = parsed.value.reason;
            }
            if (typeof parsed.value.onsiteConfirmedSilent === 'boolean') {
              onsiteConfirmedSilent = parsed.value.onsiteConfirmedSilent;
            }
          }
        }
        const snap = await options.port.stop({
          reason,
          onsiteConfirmedSilent,
          remoteDeviceId: principal.deviceId,
        });
        return encodeJsonReply(200, {
          ok: true,
          message: '已触发急停静音。',
          state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
        } as unknown as MobileJsonValue);
      }

      // All other POST control commands strictly require local LAN (§9.3; reject Tailscale/remote!).
      if (!isLan) {
        return encodeJsonReply(403, {
          ok: false,
          code: 'ACOUSTICS_REMOTE_LEASE_REQUIRED',
          message: '为确保听音室声学安全，发声测量与试听遥控仅支持家里局域网（LAN），远程 Tailscale 仅可查看状态或触发急停。',
        } as unknown as MobileJsonValue);
      }

      const parsed = parseMobileJson(input.body, MOBILE_CODEC_LIMITS, 'request');
      if (!parsed.ok || !isPlainRecord(parsed.value)) {
        throw new MobileServiceError(400, 'INVALID_REQUEST');
      }
      const body = parsed.value;

      const currentSnap = await options.port.getSnapshot();
      if (!currentSnap) {
        return encodeJsonReply(503, {
          ok: false,
          code: 'ACOUSTICS_ENGINE_UNAVAILABLE',
          message: 'Mac 端声学测量引擎尚未就绪。',
        } as unknown as MobileJsonValue);
      }

      if (
        !currentSnap.remoteControl.active ||
        currentSnap.remoteControl.authorizedDeviceId !== principal.deviceId
      ) {
        return encodeJsonReply(403, {
          ok: false,
          code: 'ACOUSTICS_REMOTE_LEASE_REQUIRED',
          message: '请先在 Mac 端「听音室」中授权本台手机进行 30 分钟内局域网遥控。',
          state: buildMobileAcousticsStateView(currentSnap, principal.deviceId, isLan),
        } as unknown as MobileJsonValue);
      }

      try {
        if (input.method === 'POST' && input.path === ACK_PATH) {
          const req: AcousticsRemoteChallengeAckRequest = {
            deviceId: principal.deviceId,
            generation: Number(body.generation),
            challengeNonce: typeof body.challengeNonce === 'string' ? body.challengeNonce : '',
            foregroundActive: Boolean(body.foregroundActive),
          };
          if (!isAcousticsCommandPayload('acoustics.remoteChallengeAck', req)) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.remoteChallengeAck(req);
          if (snap.lastError) {
            const status = snap.lastError.code === 'AUTH_EXPIRED' || snap.lastError.code === 'PHONE_OFFLINE' ? 403 : 409;
            return encodeJsonReply(status, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }

        if (input.method === 'POST' && input.path === CONFIRM_POINT_PATH) {
          const req: AcousticsConfirmPointRequest = {
            planId: typeof body.planId === 'string' ? body.planId : '',
            positionId: typeof body.positionId === 'string' ? body.positionId : '',
            commandId: typeof body.commandId === 'string' ? body.commandId : '',
            remoteDeviceId: principal.deviceId,
            ...(typeof body.challengeNonce === 'string' ? { challengeNonce: body.challengeNonce } : {}),
            ...(typeof body.repositioned === 'boolean' ? { repositioned: body.repositioned } : {}),
            ...(typeof body.standMarkerNote === 'string' ? { standMarkerNote: body.standMarkerNote } : {}),
          };
          if (!isAcousticsCommandPayload('acoustics.confirmPoint', req)) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.confirmPoint(req);
          // MB01: 协调器返回结构化拒绝（如 RECORDING_LOCKED / AUTH_EXPIRED / REFERENCE_MISSING）时，严禁返回 HTTP 200 与成功文案
          if (snap.lastError) {
            const status = snap.lastError.code === 'AUTH_EXPIRED' || snap.lastError.code === 'PHONE_OFFLINE' ? 403 : 409;
            return encodeJsonReply(status, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            message: '已完成本测点扫频采集。',
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }

        if (input.method === 'POST' && input.path === AUDITION_SWITCH_PATH) {
          const arm = body.arm;
          if (!isAcousticsCommandPayload('acoustics.switchAuditionArm', { arm })) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.switchAuditionArm(arm as AcousticsAuditionArm);
          if (snap.lastError) {
            return encodeJsonReply(409, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            message: arm === 'candidate' ? '已切换至候选校正方案。' : '已切换至原声（未校正）。',
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }

        if (input.method === 'POST' && input.path === AUDITION_PREF_PATH) {
          const preference = body.preference;
          const note = typeof body.note === 'string' ? body.note : undefined;
          const payload = note === undefined ? { preference } : { preference, note };
          if (!isAcousticsCommandPayload('acoustics.recordAuditionPreference', payload)) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.recordAuditionPreference(
            preference as AcousticsAuditionPreference,
            note,
          );
          if (snap.lastError) {
            return encodeJsonReply(409, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            message: '已记录你的听感偏好。',
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }

        if (input.method === 'POST' && input.path === REVERIFY_PATH) {
          const req: AcousticsStartReverificationRequest = {
            candidateId: typeof body.candidateId === 'string' ? body.candidateId : '',
            scope: body.scope as AcousticsStartReverificationRequest['scope'],
          };
          if (!isAcousticsCommandPayload('acoustics.startReverification', req)) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.startReverification(req);
          if (snap.lastError) {
            return encodeJsonReply(409, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            message: '已完成复测验证。',
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }

        if (input.method === 'POST' && input.path === RENEW_PATH) {
          const generation = Number(body.generation);
          if (!isAcousticsCommandPayload('acoustics.renewRemoteControl', { generation, deviceId: principal.deviceId })) {
            throw new MobileServiceError(400, 'INVALID_REQUEST');
          }
          const snap = await options.port.renewRemoteControl(generation, principal.deviceId);
          if (snap.lastError) {
            const status = snap.lastError.code === 'AUTH_EXPIRED' ? 403 : 409;
            return encodeJsonReply(status, {
              ok: false,
              code: snap.lastError.code,
              message: snap.lastError.message,
              state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
            } as unknown as MobileJsonValue);
          }
          return encodeJsonReply(200, {
            ok: true,
            message: '已续期局域网遥控授权 30 分钟。',
            state: buildMobileAcousticsStateView(snap, principal.deviceId, isLan),
          } as unknown as MobileJsonValue);
        }
      } catch (error) {
        if (error instanceof MobileServiceError) throw error;
        const message = error instanceof Error ? error.message : '声学遥控操作失败。';
        const latest = await options.port.getSnapshot().catch(() => currentSnap);
        return encodeJsonReply(409, {
          ok: false,
          code: latest?.lastError?.code ?? 'ACOUSTICS_OPERATION_FAILED',
          message,
          state: buildMobileAcousticsStateView(latest, principal.deviceId, isLan),
        } as unknown as MobileJsonValue);
      }

      throw new MobileServiceError(404, 'INVALID_REQUEST');
    },
  };
}
