import { ProtocolClient } from '../protocol/client.js';
import { createRealClock } from '../protocol/clock.js';
import { CODE } from '../protocol/limits.js';
import { validateConfigChanges, wifiPasswordIssue } from '../protocol/contract.js';
import { assessObservation, summarizeLayers } from './observe.js';
import {
  RADAR_SCALAR_KEYS,
  hasExpectedRadarParams,
  isValidUint32Ms,
  radarValuesMatch,
  validateRadarParamsSnapshot,
  validateRadarReadback,
} from './radar-readback.js';
import {
  SAVE, abandonTracking, applyCommitResult, applyStatusResult, armCommit,
  beginEdit, createSaveState, deviceKey, markUnknown, newOpId, pendingSummary, rememberDevice, redact, saveFlowLocked,
} from './pending-save.js';

const HELLO_WAIT_MS = 8000;
const RECORD_MAX = 240;
const LOG_MAX = 80;
const ATTEMPT_MAX = 8;
const MAX_RADAR_BASELINES = 32;
// Firmware allows 60 seconds for provisioning. Leave time for the final
// JOB_GET and network readback, even when a response or heartbeat takes a slot.
const WIFI_FOLLOW_MS = 75000;
const FW_RETRY_DELAYS_MS = [2000, 5000, 9000];

function normalizeRadarFirmware(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned || null;
}

function buildRadarParamsBasePayload(initial, params) {
  if (!initial || !params || typeof params !== 'object') return null;
  if (params.base) return params.base;
  const base = {};
  for (const key of RADAR_SCALAR_KEYS) {
    if (params[key] != null && initial[key] != null) base[key] = initial[key];
  }
  for (const arrKey of ['move_threshold', 'still_threshold']) {
    if (!Array.isArray(params[arrKey])) continue;
    const initArr = Array.isArray(initial[arrKey]) ? initial[arrKey] : [];
    const sparse = params[arrKey].map((v, i) => (v != null && initArr[i] != null ? initArr[i] : null));
    if (sparse.some((v) => v != null)) base[arrKey] = sparse;
  }
  if (Number.isInteger(params.gate)) {
    const idx = params.gate;
    if (params.move != null && initial.move_threshold?.[idx] != null) {
      const m = Array(initial.move_threshold.length).fill(null);
      m[idx] = initial.move_threshold[idx];
      base.move_threshold = m;
    }
    if (params.still != null && initial.still_threshold?.[idx] != null) {
      const s = Array(initial.still_threshold.length).fill(null);
      s[idx] = initial.still_threshold[idx];
      base.still_threshold = s;
    }
  }
  return Object.keys(base).length ? base : null;
}

function sameTxRecord(cur, expectedOpId, expectedTxSeq = null) {
  if (!cur || !expectedOpId || cur.opId !== expectedOpId) return false;
  if (expectedTxSeq == null) return cur.txSeq == null;
  return cur.txSeq === expectedTxSeq;
}

function normalizedRadarModel(identity) {
  const model = String(identity?.configured_model || '').trim().toLowerCase();
  return model || null;
}

function radarOpKey(identity) {
  const base = deviceKey(identity);
  if (!base) return null;
  const model = normalizedRadarModel(identity);
  return model ? `${base}|${model}` : base;
}

export function supportReport(serial, isSecureContext) {
  if (!isSecureContext) return { ok: false, reason: 'insecure_context' };
  if (!serial || typeof serial.requestPort !== 'function') return { ok: false, reason: 'no_web_serial' };
  return { ok: true, reason: null };
}

function unsent(code) {
  const error = new Error(code);
  error.code = code;
  error.sent = false;
  return error;
}

function nonce() {
  const bytes = new Uint8Array(16);
  if (globalThis.crypto && globalThis.crypto.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function emptyLayers() {
  return { port: 'closed', protocol: 'offline', radar: 'unknown', data: 'none', config: SAVE.idle };
}

export class ConsoleSession {
  constructor(options = {}) {
    this.clientFactory = options.clientFactory || ((transport, extras) => new ProtocolClient(transport, extras));
    this.clock = options.clock || createRealClock();
    this.flow = null;
    this.flowSeq = 0;
    this.helloTimeout = options.helloTimeout ?? HELLO_WAIT_MS;
    this.rpcTimeout = options.rpcTimeout ?? 1000;
    this.client = null;
    this.transport = null;
    this.detach = null;
    this.mode = 'hardware';
    this.publishedBuild = null;
    this.layers = emptyLayers();
    this.identity = null;
    this.bootId = null;
    this.sessionId = 0;
    this.capabilities = [];
    this.capRevision = null;
    this.configItems = [];
    this.configRevision = null;
    this.draft = null;
    this.draftModel = null;
    this.edited = Object.create(null);
    this.incomingConfig = null;
    this.fieldErrors = {};
    this.save = createSaveState();
    this.telemetry = null;
    this.telemetryAt = null;
    this.observations = [];
    this.logs = [];
    this.status = null;
    this.wifi = null;
    this.wifiTask = null;
    this.wifiTimer = null;
    this.wifiScan = null;
    this.actions = [];
    this.jobs = [];
    this.radarOp = null;
    this.pendingRadarOps = new Map();
    this.radarParamsBaselines = new Map();
    this.lastCommittedRadarWrite = null;
    this.radarWriteCommitSeq = 0;
    this.radarTxSeq = 0;
    this.radarRecoverySeq = 0;
    this.radarAbandoned = false;
    this.lastError = null;
    this.connectedAt = null;
    this.generation = 0;
    this.fwRefreshAttempts = 0;
    this.fwRefreshInflight = false;
    this.radarFirmwareRefreshEligible = false;
    this.attemptSeq = 0;
    this.attempts = [];
    this.onChange = options.onChange || (() => {});
  }

  now() { return this.clock.now(); }

  beginFlow(kind) {
    if (this.flow) return { ok: false, reason: 'operation_busy' };
    if (kind !== 'recover' && this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save' };
    if (this.save.phase === SAVE.committing || this.save.phase === SAVE.validating || this.save.phase === SAVE.reading || this.save.phase === SAVE.recovering) {
      return { ok: false, reason: 'operation_busy' };
    }
    const id = ++this.flowSeq;
    this.flow = { id, kind, generation: this.generation };
    return { ok: true, id };
  }

  ownsFlow(id) {
    return Boolean(this.flow && this.flow.id === id && this.flow.generation === this.generation);
  }

  captureSend(flowId) {
    const client = this.client;
    return {
      client,
      generation: this.generation,
      flowId,
      sessionId: client ? client.sessionId : this.sessionId,
      bootId: client ? client.bootId : this.bootId,
    };
  }

  ownsSend(owner) {
    return Boolean(
      owner
      && owner.client
      && this.client === owner.client
      && this.generation === owner.generation
      && this.ownsFlow(owner.flowId)
      && owner.client.sessionLive
      && owner.client.sessionId === owner.sessionId
      && owner.client.bootId === owner.bootId
    );
  }

  endFlow(id) {
    if (this.flow && this.flow.id === id) this.flow = null;
  }

  async wait(ms) {
    const wait = Math.max(0, Number(ms) || 0);
    if (this.clock && typeof this.clock.advance === 'function') {
      this.clock.advance(wait);
      return;
    }
    await new Promise((resolve) => {
      if (this.clock && this.clock.setTimeout) this.clock.setTimeout(resolve, wait);
      else setTimeout(resolve, wait);
    });
  }

  async pace() {
    const now = this.now();
    this.rpcAt = (this.rpcAt || []).filter((at) => now - at < 1000);
    if (this.rpcAt.length < 8) {
      this.rpcAt.push(now);
      return;
    }
    await this.wait(1000 - (now - this.rpcAt[0]) + 1);
    const after = this.now();
    this.rpcAt = (this.rpcAt || []).filter((at) => after - at < 1000);
    this.rpcAt.push(after);
  }

  async ownedRequest(owner, code, body, options) {
    await this.pace();
    if (!owner || this.client !== owner.client || !this.wifiOwned(owner.generation, owner.bootId)) {
      const error = new Error('session_changed');
      error.sent = false;
      throw error;
    }
    return owner.client.request(code, body, options);
  }

  async call(run, retry = true, guard = null) {
    let last;
    for (let attempt = 0; attempt < (retry ? 4 : 1); attempt += 1) {
      if (guard && !guard()) throw unsent('session_changed');
      await this.pace();
      if (guard && !guard()) throw unsent('session_changed');
      last = await run();
      const code = last && last.json && last.json.ok === false && last.json.error ? last.json.error.code : null;
      if (code !== 'RATE_LIMITED' || !retry) return last;
      const details = last.json.error.details || {};
      this.deferSend = true;
      try {
        await this.wait(details.retry_after_ms || 1000);
      } finally {
        this.deferSend = false;
      }
    }
    return last;
  }

  /**
   * One user request may find the single RPC slot held by a background ping.
   * That failure happens before any bytes are written. Wait only until that
   * request's existing deadline, then send this request once on the client
   * captured with the flow. A stop, rehandshake, or new attach cancels the
   * unsent request. Do not extend the deadline and do not send it again.
   */
  async sendWhenIdle(owner, run) {
    const once = async () => {
      if (!this.ownsSend(owner)) throw unsent('session_changed');
      return run(owner.client);
    };
    try {
      return await once();
    } catch (error) {
      if (!error || error.code !== 'rpc_inflight' || error.sent !== false) throw error;
      if (!this.ownsSend(owner)) throw unsent('session_changed');
      const pending = owner.client.pending;
      const deadline = pending && Number.isFinite(pending.deadline) ? pending.deadline : this.now();
      this.deferSend = true;
      try {
        while (owner.client.pending) {
          if (!this.ownsSend(owner)) throw unsent('session_changed');
          const remaining = deadline - this.now();
          if (remaining <= 0) throw unsent('rpc_inflight');
          await this.wait(Math.min(20, remaining));
        }
      } finally {
        this.deferSend = false;
      }
      if (!this.ownsSend(owner)) throw unsent('session_changed');
      return once();
    }
  }

  async dispatchCommit(client, owner, attempt) {
    const { id, opId, changes, baseRevision, key } = attempt;
    if (!(this.save.phase === SAVE.committing && this.save.opId === opId)) {
      const armed = armCommit(this.save, { baseRevision, changes, opId, sessionId: owner.sessionId });
      if (!armed.ok) throw unsent(armed.reason);
      this.save = Object.assign({}, armed.state, { deviceKey: key || armed.state.deviceKey, sessionId: owner.sessionId });
      this.emit();
    }
    if (!this.ownsSend(owner) || this.client !== client) throw unsent('session_changed');
    try {
      return await client.commit(changes, { baseRevision, opId });
    } catch (error) {
      if (error && error.code === 'rpc_inflight' && error.sent === false && this.ownsFlow(id) && this.save.phase === SAVE.committing && this.save.opId === opId) {
        this.save = Object.assign({}, this.save, { phase: SAVE.validating, opId: null, changes: null, message: null });
        this.emit();
      }
      throw error;
    }
  }

  snapshot() {
    return {
      mode: this.mode,
      layers: { ...this.layers, config: this.save.phase },
      identity: this.identity,
      bootId: this.bootId,
      sessionId: this.sessionId,
      sessionLive: Boolean(this.client && this.client.sessionLive),
      capabilities: this.capabilities,
      capRevision: this.capRevision,
      configItems: this.configItems,
      configRevision: this.configRevision,
      draft: this.draft,
      incomingConfig: this.incomingConfig,
      fieldErrors: this.fieldErrors,
      save: this.save,
      pending: pendingSummary(this.save),
      telemetry: this.telemetry,
      telemetryAt: this.telemetryAt,
      observations: this.observations.slice(),
      logs: this.logs.slice(),
      status: this.status,
      wifi: this.wifi ? redact(this.wifi) : null,
      wifiScan: this.wifiScan ? { ...this.wifiScan, items: this.wifiScan.items.slice() } : null,
      wifiTask: this.wifiTask ? { phase: this.wifiTask.phase, jobId: this.wifiTask.jobId, opId: this.wifiTask.opId, reason: this.wifiTask.reason || null } : null,
      actions: this.actions,
      jobs: this.jobs,
      radarEngineering: this.status?.radar_engineering || null,
      radarParams: this.status?.radar_params || null,
      radarOp: this.radarOp,
      pendingRadarWrite: this.getPendingRadarWrite(),
      lastCommittedRadarWrite: this.lastCommittedRadarWrite,
      radarAbandoned: this.radarAbandoned,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
      generation: this.generation,
      simulation: this.mode !== 'hardware',
      serialPortName: this.layers.port === 'open' && this.mode === 'hardware' ? this.transport?.portName || null : null,
    };
  }

  emit() { this.onChange(this.snapshot()); }

  feature(id) { return this.capabilities.find((item) => item.id === id) || null; }

  supports(id) {
    const item = this.feature(id);
    return Boolean(item && item.supported !== false);
  }

  beginAttempt() {
    this.attemptSeq += 1;
    this.attempts.push({
      id: this.attemptSeq,
      current: true,
      startedMs: this.now(),
      outcome: 'starting',
      steps: [],
      lastInit: null,
      failure: null,
      identity: null,
      responses: 0,
      observations: 0,
      lastResponseMs: null,
      lastObservationMs: null,
      heartbeat: { state: 'not_started', okCount: 0, lastOkMs: null },
      endedMs: null,
    });
    if (this.attempts.length > ATTEMPT_MAX) this.attempts.splice(0, this.attempts.length - ATTEMPT_MAX);
  }

  currentAttempt() {
    const attempt = this.attempts[this.attempts.length - 1];
    return attempt && attempt.current ? attempt : null;
  }

  noteStep(name, state, code) {
    const attempt = this.currentAttempt();
    if (!attempt) return;
    attempt.steps.push({
      name,
      state,
      code: code || null,
      atMs: this.now() - attempt.startedMs,
    });
    if (state === 'ok' && ['hello', 'capabilities', 'actions', 'config', 'subscribe', 'status', 'device_info'].includes(name)) {
      attempt.lastInit = name;
    }
  }

  noteAcceptedResponse(info) {
    const attempt = this.currentAttempt();
    if (!attempt) return;
    attempt.responses += 1;
    attempt.lastResponseMs = this.now() - attempt.startedMs;
    if (info && info.code === CODE.PING && info.ok === true) {
      attempt.heartbeat.state = 'ok';
      attempt.heartbeat.okCount += 1;
      attempt.heartbeat.lastOkMs = attempt.lastResponseMs;
    }
  }

  noteObservation() {
    const attempt = this.currentAttempt();
    if (!attempt) return;
    attempt.observations += 1;
    attempt.lastObservationMs = this.now() - attempt.startedMs;
  }

  rememberAttemptIdentity() {
    const attempt = this.currentAttempt();
    if (!attempt || !this.identity) return;
    attempt.identity = {
      configured_model: this.identity.configured_model || null,
      dimension: this.identity.dimension || null,
      firmware_version: this.identity.firmware_version || null,
      radar_firmware_version: this.identity.radar_firmware_version ?? null,
    };
  }

  applyRadarFirmwareStatus(status) {
    if (!status || !this.identity || !Object.hasOwn(status, 'radar_firmware_version')) return;
    const normalized = normalizeRadarFirmware(status.radar_firmware_version);
    this.radarFirmwareRefreshEligible = normalized == null;
    if ((this.identity.radar_firmware_version ?? null) === normalized) return;
    this.identity = { ...this.identity, radar_firmware_version: normalized };
    this.rememberAttemptIdentity();
  }

  failInit(name, code) {
    const reason = code || 'failed';
    this.noteStep(name, 'failed', reason);
    const attempt = this.currentAttempt();
    if (attempt && attempt.outcome === 'starting') {
      attempt.failure = { step: name, code: reason, scope: name };
      attempt.outcome = 'init_failed';
    }
    this.lastError = {
      scope: name,
      code: reason,
      hint: name === 'hello' && reason === 'timeout' ? 'no_protocol_response' : null,
    };
    if (reason === 'VERSION_UNSUPPORTED') this.layers.protocol = 'incompatible';
    else if (name === 'hello' && (reason === 'timeout' || reason === 'no_response')) this.layers.protocol = 'no_response';
    else this.layers.protocol = 'failed';
    this.emit();
  }

  markSessionExpired(code) {
    this.layers.protocol = 'session_expired';
    const devKey = radarOpKey(this.identity);
    const pending = this.getPendingRadarWrite(devKey);
    if (pending && pending.state === 'running') {
      const nextPending = this.transitionPendingRadarWrite(
        devKey,
        pending.opId,
        pending.txSeq ?? null,
        'unknown',
        { reason: 'session_expired' },
      );
      if (nextPending && (!this.radarOp || this.radarOp.opId === pending.opId)) {
        this.radarOp = clone(nextPending);
      }
    }
    const attempt = this.currentAttempt();
    if (!attempt || attempt.outcome !== 'online') return;
    attempt.outcome = 'session_expired';
    attempt.failure = { step: 'session', code: code || 'session_expired', scope: 'lease' };
    this.lastError = { scope: 'session', code: 'session_expired', hint: null };
  }

  finishAttempt(outcome) {
    const attempt = this.currentAttempt();
    if (!attempt) return;
    if (attempt.outcome === 'starting' || attempt.outcome === 'online') attempt.outcome = outcome;
    attempt.current = false;
    attempt.endedMs = this.now() - attempt.startedMs;
  }

  connectionSummary() {
    return this.attempts.map((attempt) => ({
      id: attempt.id,
      current: attempt.current,
      historical: !attempt.current,
      outcome: attempt.outcome,
      lastInit: attempt.lastInit,
      failure: attempt.failure,
      identity: attempt.identity,
      responses: attempt.responses,
      observations: attempt.observations,
      lastResponseMs: attempt.lastResponseMs,
      heartbeat: attempt.heartbeat,
      lastObservationMs: attempt.lastObservationMs,
      endedMs: attempt.endedMs,
      steps: attempt.steps,
    }));
  }

  async attach(transport, options = {}) {
    const mode = options.mode || 'hardware';
    const detach = options.detach || null;
    await this.stop();
    this.generation += 1;
    const generation = this.generation;
    this.mode = mode;
    this.transport = transport;
    this.detach = detach;
    this.layers = { port: 'open', protocol: 'handshake', radar: 'unknown', data: 'none', config: this.save.phase };
    this.identity = null;
    this.bootId = null;
    this.lastError = null;
    this.fwRefreshAttempts = 0;
    this.fwRefreshInflight = false;
    this.radarFirmwareRefreshEligible = false;
    this.telemetry = null;
    this.wifi = null;
    this.wifiTask = null;
    this.observations = [];
    this.logs = [];
    this.wifi = null;
    this.status = null;
    this.jobs = [];
    this.radarOp = null;
    this.lastCommittedRadarWrite = null;
    this.radarAbandoned = false;
    this.beginAttempt();
    let opened = null;
    opened = this.clientFactory(transport, {
      clock: this.clock,
      helloTimeout: this.helloTimeout,
      rpcTimeout: this.rpcTimeout,
      onEvent: (frame) => {
        if (generation !== this.generation || this.client !== opened) return;
        this.takeEvent(frame);
      },
      onDiagnostic: (info) => {
        if (generation !== this.generation || this.client !== opened) return;
        this.noteAcceptedResponse(info);
      },
    });
    this.client = opened;
    if (transport.start) transport.start();
    this.emit();
    let opening = 'hello';
    try {
      const hello = await this.client.hello({ client: { name: 'mmwave-web-console', version: '0.3.0' }, nonce: nonce(), minorMax: 0 });
      if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
      if (!hello.json || hello.json.ok !== true) {
        const code = hello.json && hello.json.error ? hello.json.error.code : 'handshake_failed';
        this.failInit('hello', code);
        return { ok: false, reason: code };
      }
      const result = hello.json.result;
      this.sessionId = this.client.sessionId;
      this.bootId = result.boot_id;
      this.identity = Object.assign({}, result.identity || {}, {
        boot_id: result.boot_id,
        protocol: result.protocol,
        configured_model_note: 'configured_model is a firmware setting, not a detected radar',
      });
      if (Object.hasOwn(this.identity, 'radar_firmware_version')) {
        this.identity.radar_firmware_version = normalizeRadarFirmware(this.identity.radar_firmware_version);
        if (this.identity.radar_firmware_version == null) this.radarFirmwareRefreshEligible = true;
      }
      this.layers.protocol = 'online';
      this.layers.radar = 'waiting_first_frame';
      this.connectedAt = this.now();
      this.noteStep('hello', 'ok');
      this.rememberAttemptIdentity();
      this.save = rememberDevice(this.save, Object.assign({}, this.identity, { boot_id: this.bootId }), this.sessionId);
      const dKey = radarOpKey(this.identity);
      const pendingRadar = dKey ? this.pendingRadarOps.get(dKey) : null;
      this.radarOp = pendingRadar && pendingRadar.state === 'unknown' ? clone(pendingRadar) : null;
      const model = this.identity.configured_model;
      if (this.draftModel && model && this.draftModel !== model) {
        this.draft = null;
        this.draftModel = null;
        this.edited = Object.create(null);
        this.incomingConfig = null;
        this.fieldErrors = {};
      }
      opening = 'capabilities';
      try {
        await this.loadCapabilities();
      } catch (error) {
        if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
        const code = error && error.message ? error.message : 'capabilities_failed';
        this.failInit('capabilities', code);
        return { ok: false, reason: code };
      }
      opening = 'config';
      let config;
      try {
        config = await this.readConfig(null);
      } catch (error) {
        if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
        const code = error && error.message ? error.message : 'config_read_failed';
        this.failInit('config', code);
        return { ok: false, reason: code };
      }
      if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
      if (!config.ok && config.reason === 'pending_save') {
        this.noteStep('config', 'skipped', 'pending_save');
      } else if (!config.ok) {
        this.failInit('config', config.code || config.reason || 'config_read_failed');
        return { ok: false, reason: config.reason || 'config_read_failed' };
      } else {
        this.noteStep('config', 'ok');
      }
      opening = 'subscribe';
      let subscribed;
      try {
        subscribed = await this.subscribe();
      } catch (error) {
        if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
        const code = error && error.message ? error.message : 'subscribe_failed';
        this.failInit('subscribe', code);
        return { ok: false, reason: code };
      }
      if (!subscribed.ok) {
        this.failInit('subscribe', subscribed.code || 'subscribe_failed');
        return { ok: false, reason: subscribed.code || 'subscribe_failed' };
      }
      this.noteStep('subscribe', 'ok');
      try {
        await this.refreshStatus();
        this.noteStep('status', 'ok');
      } catch (error) {
        this.noteStep('status', 'failed', error && error.message ? error.message : 'status_failed');
      }
      try {
        const frame = await this.ownedRequest({ client: this.client, generation, bootId: this.bootId }, CODE.DEVICE_INFO, {});
        if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
        if (frame.json?.ok) {
          this.mergeDeviceInfo(frame.json.result);
          this.rememberAttemptIdentity();
          this.noteStep('device_info', 'ok');
        } else {
          const code = frame.json && frame.json.error ? frame.json.error.code : 'device_info_failed';
          this.noteStep('device_info', 'failed', code);
        }
      } catch (error) {
        this.noteStep('device_info', 'failed', error && error.message ? error.message : 'device_info_failed');
      }
      if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
      this.client.startHeartbeat();
      this.noteStep('heartbeat', 'scheduled');
      const scheduled = this.currentAttempt();
      if (scheduled && scheduled.heartbeat.state === 'not_started') scheduled.heartbeat.state = 'scheduled';
      const attempt = this.currentAttempt();
      if (attempt && attempt.outcome === 'starting') attempt.outcome = 'online';
      this.emit();
      return { ok: true, identity: this.identity, simulation: this.mode !== 'hardware' };
    } catch (error) {
      if (generation !== this.generation) return { ok: false, reason: 'stale_generation' };
      const message = error && error.message ? error.message : 'handshake_failed';
      if (!this.currentAttempt()?.failure) this.failInit(opening, message);
      return { ok: false, reason: this.lastError && this.lastError.code ? this.lastError.code : message };
    }
  }

  async loadCapabilities() {
    const page = await this.readPages(CODE.CAPABILITIES_LIST);
    this.capabilities = page.items;
    this.capRevision = page.revision;
    this.noteStep('capabilities', 'ok');
    this.actions = [];
    try {
      const actions = await this.readPages(CODE.ACTIONS_LIST);
      this.actions = actions.items;
      this.noteStep('actions', 'ok');
    } catch (error) {
      this.actions = [];
      this.noteStep('actions', 'failed', error && error.message ? error.message : 'actions_failed');
    }
  }

  async readPages(code) {
    const items = [];
    let cursor = null;
    let revision = null;
    let guard = 0;
    do {
      const frame = await this.call(() => this.client.request(code, { cursor }));
      if (!frame.json || frame.json.ok !== true) {
        const codeName = frame.json && frame.json.error ? frame.json.error.code : 'page_failed';
        throw new Error(codeName);
      }
      const result = frame.json.result;
      if (revision != null && result.revision != null && result.revision !== revision) throw new Error('revision_changed_mid_page');
      revision = result.revision != null ? result.revision : revision;
      for (const item of result.items || []) items.push(item);
      cursor = result.next_cursor || null;
      guard += 1;
    } while (cursor && guard < 64);
    return { items, revision };
  }

  async readConfig(cursor = null, options = {}) {
    if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save' };
    const locked = this.flow || saveFlowLocked(this.save);
    if (locked && !options.allowDuringFlow) return { ok: false, reason: 'operation_busy' };
    const generation = this.generation;
    const items = [];
    let revision = null;
    let next = cursor;
    let guard = 0;
    do {
      const frame = await this.call(() => this.client.readConfig(next));
      if (!this.readStillCurrent(generation, options.flowId)) return { ok: false, reason: 'stale_generation' };
      if (!frame.json || frame.json.ok !== true) {
        const code = frame.json && frame.json.error ? frame.json.error.code : null;
        return { ok: false, reason: 'config_read_failed', code };
      }
      const result = frame.json.result;
      if (revision != null && result.revision !== revision) return { ok: false, reason: 'revision_changed_mid_page' };
      revision = result.revision;
      for (const item of result.items || []) items.push(item);
      next = result.next_cursor || null;
      guard += 1;
    } while (next && guard < 64);
    if (!this.readStillCurrent(generation, options.flowId)) return { ok: false, reason: 'stale_generation' };
    if (options.preserveSave) {
      this.configItems = items;
      this.configRevision = revision;
      this.emit();
      return { ok: true, revision, items };
    }
    return this.applyConfigSnapshot(items, revision);
  }

  async subscribe() {
    const streams = [
      { id: 'telemetry', max_rate_hz: 5 },
      { id: 'status', max_rate_hz: 1 },
      { id: 'config', max_rate_hz: 1 },
      { id: 'logs', max_rate_hz: 2 },
    ];
    const frame = await this.call(() => this.client.subscribe(streams, 8000));
    const ok = Boolean(frame.json && frame.json.ok);
    const code = ok ? null : (frame.json && frame.json.error && frame.json.error.code) || 'subscribe_failed';
    return { ok, code };
  }

  takeEvent(frame) {
    if (!this.client || !this.client.sessionLive || frame.sessionId !== this.client.sessionId) return;
    if (frame.code === CODE.TELEMETRY) {
      const body = frame.json;
      this.telemetry = body;
      this.telemetryAt = frame.receivedAt != null ? frame.receivedAt : this.now();
      this.syncDataLayers();
      this.observations.push({
        source_seq: body.source_seq,
        sent_ms: body.sent_ms,
        receivedAt: this.telemetryAt,
        origin: body.origin,
        presence: body.presence,
        targets: body.targets,
      });
      if (this.observations.length > RECORD_MAX) this.observations.splice(0, this.observations.length - RECORD_MAX);
      this.noteObservation();
    } else if (frame.code === CODE.LOG) {
      this.logs.push(redact(frame.json));
      if (this.logs.length > LOG_MAX) this.logs.splice(0, this.logs.length - LOG_MAX);
    } else if (frame.code === CODE.STATUS_CHANGED) {
      this.applyStatusSnapshot(frame.json, { merge: true });
    } else if (frame.code === CODE.CONFIG_CHANGED) {
      const payload = frame.json || {};
      const ownWrite = payload.op_id && payload.op_id === this.save.opId;
      const ownEcho = payload.origin === 'web' && (this.save.phase === SAVE.persisted || saveFlowLocked(this.save));
      if (!ownWrite && !ownEcho && !saveFlowLocked(this.save) && !this.flow) {
        this.save = Object.assign({}, this.save, { phase: SAVE.conflict, message: 'revision_conflict' });
      }
    } else if (frame.code === CODE.JOB_CHANGED) {
      this.jobs = mergeJob(this.jobs, frame.json);
    }
    this.emit();
  }

  observationView(now) {
    const at = now == null ? this.now() : now;
    const live = Boolean(this.client && this.client.sessionLive && this.layers.protocol === 'online');
    const context = {
      sessionLive: live,
      protocol: this.layers.protocol,
      bootId: this.bootId,
      activeBootId: this.client ? this.client.bootId : null,
      sentMs: this.telemetry ? this.telemetry.sent_ms : null,
      receivedAt: this.telemetryAt,
      staleAfterMs: 8000,
      now: at,
    };
    const qualityOf = live ? (field, next) => this.client.qualityOf(field, next) : () => 'stale';
    return assessObservation(this.telemetry, context, qualityOf);
  }

  presenceView(now) {
    const view = this.observationView(now);
    return { state: view.presence, historical: view.historical === true };
  }

  touchClock() {
    const before = this.freshnessStamp();
    if (this.client) this.client.poll(this.now());
    if (this.client && this.layers.protocol === 'online' && (!this.client.sessionLive || this.client.sessionExpired(this.now()))) {
      this.markSessionExpired('session_expired');
    }
    this.syncDataLayers();
    if (before !== this.freshnessStamp()) this.emit();
    this.maybeRefreshRadarFirmware();
    return this.observationView();
  }

  maybeRefreshRadarFirmware() {
    if (this.layers.protocol !== 'online' || !this.client || !this.client.sessionLive) return;
    if (this.client.sessionExpired(this.now()) || this.client.inflight() || this.flow || this.fwRefreshInflight) return;
    if (!this.identity || !this.radarFirmwareRefreshEligible || this.identity.radar_firmware_version != null) return;
    if (this.connectedAt == null || this.fwRefreshAttempts >= FW_RETRY_DELAYS_MS.length) return;
    if (this.now() - this.connectedAt < FW_RETRY_DELAYS_MS[this.fwRefreshAttempts]) return;
    const owner = { client: this.client, generation: this.generation, bootId: this.bootId };
    this.fwRefreshAttempts += 1;
    this.fwRefreshInflight = true;
    this.ownedRequest(owner, CODE.DEVICE_INFO, {})
      .then((frame) => {
        if (!this.wifiOwned(owner.generation, owner.bootId) || this.client !== owner.client) return;
        if (frame.json?.ok) {
          this.mergeDeviceInfo(frame.json.result);
          this.rememberAttemptIdentity();
          this.emit();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.generation === owner.generation) this.fwRefreshInflight = false;
      });
  }

  freshnessStamp() {
    const view = this.observationView();
    return [this.layers.protocol, this.layers.radar, this.layers.data, view.presence, view.targets, view.vitals, view.gates, view.live].join('|');
  }

  syncDataLayers() {
    if (!this.telemetry) return;
    if (this.layers.protocol !== 'online') {
      if (this.layers.radar === 'healthy' || this.layers.radar === 'partial') this.layers.radar = 'stale';
      if (this.layers.data === 'valid' || this.layers.data === 'partial') this.layers.data = 'stale';
      return;
    }
    const summary = summarizeLayers(this.observationView());
    this.layers.radar = summary.radar;
    this.layers.data = summary.data;
  }

  async rehandshake() {
    const unsentWait = this.deferSend === true
      && this.save.phase !== SAVE.committing
      && this.save.phase !== SAVE.reading
      && this.save.phase !== SAVE.recovering
      && this.save.phase !== SAVE.unknown;
    if (!unsentWait && (this.save.phase === SAVE.committing || this.save.phase === SAVE.validating || this.save.phase === SAVE.reading || this.flow)) {
      return { ok: false, reason: 'operation_busy', state: this.save };
    }
    if (!this.transport) return { ok: false, reason: 'no_port' };
    const transport = this.transport;
    const mode = this.mode;
    const detach = this.detach;
    this.transport = null;
    this.detach = null;
    if (this.client) {
      try { this.client.disconnect(); } catch { /* already closed */ }
      this.client = null;
    }
    return this.attach(transport, { mode, detach });
  }

  editDraft(key, value) {
    if (this.save.phase === SAVE.conflict) return { ok: false, reason: 'revision_conflict', state: this.save };
    if (this.save.phase === SAVE.unknown || this.flow || saveFlowLocked(this.save)) {
      return { ok: false, reason: this.save.phase === SAVE.unknown ? 'pending_blocks_edit' : 'operation_busy' };
    }
    this.draft = Object.assign({}, this.draft || {}, { [key]: value });
    this.fieldErrors = Object.assign({}, this.fieldErrors, { [key]: undefined });
    const base = this.configItems.find((item) => item.key === key);
    const same = JSON.stringify(value) === JSON.stringify(base ? base.value : undefined);
    if (same) delete this.edited[key];
    else this.edited[key] = true;
    if (!this.hasEdits()) {
      this.save = Object.assign({}, this.save, {
        phase: SAVE.idle,
        message: null,
        readback: null,
        opId: null,
        changes: null,
        baseRevision: this.configRevision,
      });
    } else {
      this.save = beginEdit(this.save);
    }
    this.emit();
    return { ok: true };
  }

  discardDraft() {
    if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save', state: this.save };
    if (this.save.phase === SAVE.conflict) return { ok: false, reason: 'revision_conflict', state: this.save };
    if (this.flow || saveFlowLocked(this.save)) return { ok: false, reason: 'operation_busy', state: this.save };
    this.draft = Object.fromEntries(this.configItems.map((item) => [item.key, clone(item.value)]));
    this.edited = Object.create(null);
    this.incomingConfig = null;
    this.fieldErrors = {};
    this.save = Object.assign(createSaveState(), {
      phase: SAVE.idle,
      deviceKey: this.save.deviceKey,
      sessionId: this.sessionId,
      baseRevision: this.configRevision,
    });
    this.emit();
    return { ok: true, state: this.save };
  }

  localChanges() {
    const draft = this.draft || {};
    const changes = {};
    for (const key of Object.keys(this.edited)) {
      if (Object.prototype.hasOwnProperty.call(draft, key)) changes[key] = clone(draft[key]);
    }
    return changes;
  }

  async validateDraft(options = {}) {
    const nested = options.flowId != null && this.ownsFlow(options.flowId);
    let id = nested ? options.flowId : null;
    if (!nested) {
      if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save', state: this.save };
      const flow = this.beginFlow('validate');
      if (!flow.ok) return { ok: false, reason: flow.reason === 'pending_save' ? 'pending_save' : 'operation_busy', state: this.save };
      id = flow.id;
      this.save = Object.assign({}, this.save, { phase: SAVE.validating, message: null });
      this.emit();
    }
    const generation = this.generation;
    const baseRevision = options.baseRevision != null ? options.baseRevision : this.configRevision;
    try {
      const changes = clone(this.localChanges());
      const local = validateConfigChanges(changes, this.capabilities, this.draft);
      if (!this.ownsFlow(id)) return { ok: false, reason: 'stale_generation', state: this.save };
      if (!local.ok) {
        const field = local.details && local.details.field;
        this.fieldErrors = field ? { [field]: local.message } : { _form: local.message };
        this.save = Object.assign({}, this.save, { phase: SAVE.failed, message: local.message });
        if (!nested) this.endFlow(id);
        this.emit();
        return { ok: false, reason: local.message, field, source: 'local', state: this.save };
      }
      this.fieldErrors = {};
      const owner = this.captureSend(id);
      const frame = await this.sendWhenIdle(owner, (client) => this.call(
        () => client.request(CODE.CONFIG_VALIDATE, { base_revision: baseRevision, changes }),
        true,
        () => this.ownsSend(owner),
      ));
      if (!this.ownsFlow(id) || this.generation !== generation) return { ok: false, reason: 'stale_generation', state: this.save };
      if (!frame.json || frame.json.ok !== true) {
        const code = frame.json && frame.json.error ? frame.json.error.code : 'validate_failed';
        if (code === 'REVISION_CONFLICT') {
          this.save = Object.assign({}, this.save, { phase: SAVE.conflict, message: 'revision_conflict', baseRevision: this.configRevision });
        } else {
          const field = frame.json && frame.json.error && frame.json.error.details ? frame.json.error.details.field : null;
          this.fieldErrors = field ? { [field]: code } : { _form: code };
          this.save = Object.assign({}, this.save, { phase: SAVE.failed, message: code });
        }
        if (!nested) this.endFlow(id);
        this.emit();
        return { ok: false, reason: code, source: 'device', state: this.save };
      }
      if (!nested) {
        this.save = Object.assign({}, this.save, { phase: SAVE.editing, message: 'validated' });
        this.endFlow(id);
        this.emit();
      }
      return { ok: true, changes, restart_required: frame.json.result.restart_required === true, state: this.save };
    } catch (error) {
      if (this.ownsFlow(id) && this.save.phase === SAVE.validating) {
        this.save = Object.assign({}, this.save, { phase: SAVE.failed, message: error && (error.code || error.message) ? (error.code || error.message) : 'validate_failed' });
        this.emit();
      }
      if (!nested) this.endFlow(id);
      const reason = error && (error.code || error.message) ? (error.code || error.message) : 'validate_failed';
      const result = { ok: false, reason, state: this.save };
      if (error && error.sent === false) result.sent = false;
      return result;
    }
  }

  async commitDraft() {
    if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_blocks_new_save', state: this.save };
    if (this.save.phase === SAVE.conflict) return { ok: false, reason: 'revision_conflict', state: this.save };
    if (this.save.message === 'persisted_readback_failed') return { ok: false, reason: 'readback_required', state: this.save };
    const flow = this.beginFlow('commit');
    if (!flow.ok) return { ok: false, reason: flow.reason === 'pending_save' ? 'pending_blocks_new_save' : 'operation_busy', state: this.save };
    const id = flow.id;
    const generation = this.generation;
    const baseRevision = this.configRevision;
    const sessionId = this.client ? this.client.sessionId : this.sessionId;
    const key = deviceKey(this.identity);
    this.save = Object.assign({}, this.save, { phase: SAVE.validating, message: null, readback: null });
    this.emit();
    try {
      const validated = await this.validateDraft({ flowId: id, baseRevision });
      if (!this.ownsFlow(id)) return { ok: false, reason: 'stale_generation', sent: false, state: this.save };
      if (!validated.ok) {
        this.endFlow(id);
        return validated;
      }
      if (!this.client || !this.client.sessionLive || this.generation !== generation || this.configRevision !== baseRevision) {
        this.save = Object.assign({}, this.save, { phase: SAVE.conflict, message: 'revision_changed', opId: null, changes: null });
        this.endFlow(id);
        this.emit();
        return { ok: false, reason: 'revision_changed', state: this.save };
      }
      const changes = clone(validated.changes);
      const opId = newOpId();
      const owner = this.captureSend(id);
      const armed = armCommit(this.save, { baseRevision, changes, opId, sessionId: owner.sessionId });
      if (!armed.ok) {
        this.endFlow(id);
        return armed;
      }
      this.save = Object.assign({}, armed.state, { deviceKey: key || armed.state.deviceKey, sessionId: owner.sessionId });
      this.emit();
      let frame;
      try {
        frame = await this.sendWhenIdle(owner, (client) => this.dispatchCommit(client, owner, { id, opId, changes, baseRevision, key }));
      } catch (error) {
        if (error && error.sent === false) {
          if (this.ownsFlow(id) && this.generation === generation && this.save.phase !== SAVE.unknown) {
            this.save = Object.assign({}, this.save, {
              phase: SAVE.failed,
              message: error.code || 'not_sent',
              opId: null,
              changes: null,
            });
            this.emit();
          }
          this.endFlow(id);
          return { ok: false, reason: error.code || 'not_sent', sent: false, state: this.save };
        }
        if (this.ownsFlow(id) && this.save.phase === SAVE.committing && this.save.opId === opId) {
          this.save = markUnknown(this.save, 'commit_failed');
          this.emit();
        }
        this.endFlow(id);
        return { ok: false, reason: error && (error.code || error.message) ? (error.code || error.message) : 'commit_failed', state: this.save };
      }
      if (!this.ownsFlow(id) || this.save.phase !== SAVE.committing || this.save.opId !== opId) {
        this.endFlow(id);
        return { ok: false, reason: this.save.phase === SAVE.unknown ? 'unknown' : 'stale_generation', state: this.save };
      }
      this.save = applyCommitResult(this.save, frame);
      if (this.save.phase === SAVE.unknown) {
        this.endFlow(id);
        this.emit();
        return { ok: false, reason: 'unknown', state: this.save };
      }
      if (this.save.phase === SAVE.conflict || this.save.phase === SAVE.failed) {
        this.endFlow(id);
        this.emit();
        return { ok: false, reason: this.save.message, state: this.save };
      }
      if (this.save.phase !== SAVE.persisted) {
        if (this.save.phase === SAVE.committing && this.save.opId === opId) this.save = markUnknown(this.save, 'save_result_unconfirmed');
        this.endFlow(id);
        this.emit();
        return { ok: false, reason: 'unknown', state: this.save };
      }
      const read = await this.confirmReadback({ flowId: id, generation, changes, ackRevision: this.save.baseRevision, messageOk: 'persisted_and_read_back' });
      this.endFlow(id);
      return read;
    } catch (error) {
      if (this.ownsFlow(id) && this.save.phase === SAVE.committing && this.save.opId) {
        this.save = markUnknown(this.save, 'commit_failed');
        this.emit();
      }
      this.endFlow(id);
      return { ok: false, reason: error && error.message ? error.message : 'commit_failed', state: this.save };
    }
  }

  async confirmReadback({ flowId, generation, changes, ackRevision, messageOk }) {
    if (!this.ownsFlow(flowId) || this.generation !== generation) {
      return { ok: false, reason: 'stale_generation', state: this.save };
    }
    this.save = Object.assign({}, this.save, { phase: SAVE.reading, message: 'persisted', readPurpose: 'readback' });
    this.emit();
    let read;
    try {
      read = await this.readConfig(null, { allowDuringFlow: true, preserveSave: true, flowId });
    } catch (error) {
      read = { ok: false, reason: error && error.message ? error.message : 'config_read_failed' };
    }
    if (!this.ownsFlow(flowId) || this.generation !== generation) {
      return { ok: false, reason: 'stale_generation', state: this.save };
    }
    const finish = (message, ok) => {
      this.draft = Object.fromEntries(this.configItems.map((item) => [item.key, clone(item.value)]));
      this.edited = Object.create(null);
      this.incomingConfig = null;
      this.save = Object.assign({}, this.save, {
        phase: SAVE.persisted,
        message,
        readback: ok ? this.configRevision : null,
        opId: null,
        changes: null,
        readPurpose: null,
      });
      this.emit();
      return { ok, reason: message, state: this.save };
    };
    if (!read.ok) {
      this.edited = Object.create(null);
      this.save = Object.assign({}, this.save, {
        phase: SAVE.persisted,
        message: 'persisted_readback_failed',
        readback: null,
        opId: null,
        changes: null,
        readPurpose: null,
      });
      this.emit();
      return { ok: false, reason: 'persisted_readback_failed', state: this.save };
    }
    const sameRevision = String(this.configRevision) === String(ackRevision);
    if (!sameRevision || !valuesMatch(this.configItems, changes)) return finish('readback_diverged', false);
    return finish(messageOk, true);
  }

  async recoverPending() {
    if (this.save.phase !== SAVE.unknown || !this.save.opId) return { ok: false, reason: 'not_pending' };
    if (!this.client || !this.client.sessionLive) return { ok: false, reason: 'not_online', state: this.save };
    const liveKey = deviceKey(this.identity);
    if (this.save.deviceKey && liveKey && this.save.deviceKey !== liveKey) return { ok: false, reason: 'wrong_device', state: this.save };
    if (this.flow) return { ok: false, reason: 'operation_busy', state: this.save };
    const flow = this.beginFlow('recover');
    if (!flow.ok) return { ok: false, reason: 'operation_busy', state: this.save };
    const id = flow.id;
    const generation = this.generation;
    const changes = clone(this.save.changes);
    const opId = this.save.opId;
    let frame;
    try {
      frame = await this.call(() => this.client.commitStatus(opId));
    } catch (error) {
      this.endFlow(id);
      return { ok: false, reason: error && error.message ? error.message : 'status_failed', state: this.save };
    }
    if (!this.ownsFlow(id) || this.generation !== generation || this.save.opId !== opId || !this.client) {
      this.endFlow(id);
      return { ok: false, reason: 'stale_generation', state: this.save };
    }
    const applied = applyStatusResult(this.save, frame, { sessionId: this.client.sessionId, deviceKey: liveKey });
    this.save = applied.state;
    if (!applied.accepted) {
      this.endFlow(id);
      this.emit();
      return { ok: false, reason: applied.reason || this.save.message, state: this.save };
    }
    const read = await this.confirmReadback({
      flowId: id,
      generation,
      changes,
      ackRevision: this.save.baseRevision,
      messageOk: 'confirmed_by_status',
    });
    this.endFlow(id);
    return { ok: read.ok === true, reason: read.ok ? 'confirmed_by_status' : read.reason, state: this.save };
  }

  abandonPending() {
    const result = abandonTracking(this.save);
    this.save = result.state;
    this.emit();
    return result;
  }

  async reloadFromDevice() {
    if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save', state: this.save };
    if (this.flow || saveFlowLocked(this.save)) return { ok: false, reason: 'operation_busy', state: this.save };
    const flow = this.beginFlow('reload');
    if (!flow.ok) return { ok: false, reason: 'operation_busy', state: this.save };
    const generation = this.generation;
    this.save = Object.assign({}, this.save, {
      phase: SAVE.reading,
      message: null,
      opId: null,
      changes: null,
      readback: null,
      readPurpose: 'load',
    });
    this.fieldErrors = {};
    this.emit();
    try {
      const read = await this.readConfig(null, { allowDuringFlow: true, preserveSave: true, flowId: flow.id });
      if (!this.ownsFlow(flow.id) || this.generation !== generation) return { ok: false, reason: 'stale_generation', state: this.save };
      if (read.ok) {
        this.draft = Object.fromEntries(this.configItems.map((item) => [item.key, clone(item.value)]));
        this.edited = Object.create(null);
        this.incomingConfig = null;
        this.save = Object.assign({}, this.save, {
          phase: SAVE.idle,
          baseRevision: this.configRevision,
          message: null,
          opId: null,
          changes: null,
          readback: null,
          readPurpose: null,
        });
      } else if (this.save.phase === SAVE.reading && this.save.readPurpose === 'load') {
        this.save = Object.assign({}, this.save, {
          phase: this.hasEdits() ? SAVE.conflict : SAVE.failed,
          message: this.hasEdits() ? 'revision_conflict' : (read.reason || 'config_read_failed'),
          readPurpose: null,
        });
      }
      this.emit();
      return read.ok ? read : { ok: false, reason: read.reason, state: this.save };
    } catch (error) {
      if (this.ownsFlow(flow.id) && this.save.phase === SAVE.reading && this.save.readPurpose === 'load') {
        this.save = Object.assign({}, this.save, { phase: SAVE.failed, message: 'config_read_failed', readPurpose: null });
        this.emit();
      }
      return { ok: false, reason: error && error.message ? error.message : 'config_read_failed', state: this.save };
    } finally {
      this.endFlow(flow.id);
    }
  }

  trustedRadarBaseline(devKey = radarOpKey(this.identity), bootId = this.bootId) {
    if (!devKey || !bootId) return null;
    const entry = this.radarParamsBaselines.get(devKey);
    if (!entry || entry.bootId !== bootId || !isValidUint32Ms(entry.readMs)) return null;
    return entry;
  }

  pruneRadarBaselines(activeKey = null) {
    if (this.radarParamsBaselines.size <= MAX_RADAR_BASELINES) return;
    for (const key of this.radarParamsBaselines.keys()) {
      if (this.radarParamsBaselines.size <= MAX_RADAR_BASELINES) break;
      if (key === activeKey || this.pendingRadarOps.has(key)) continue;
      this.radarParamsBaselines.delete(key);
    }
  }

  applyStatusSnapshot(rawStatus, options = {}) {
    const merge = Boolean(options.merge);
    const client = options.client ?? this.client;
    const generation = options.generation ?? this.generation;
    const bootId = options.bootId ?? this.bootId;
    const identity = options.identity ?? this.identity;
    if (!client || this.client !== client || this.generation !== generation || this.bootId !== bootId) {
      return { applied: false, status: this.status, rawStatus: null };
    }
    const rawRedacted = redact(rawStatus);
    const nextStatus = merge
      ? Object.assign({}, this.status || {}, rawRedacted)
      : Object.assign({}, rawRedacted);
    const devKey = radarOpKey(identity);
    const configuredModel = normalizedRadarModel(identity);
    const trusted = this.trustedRadarBaseline(devKey, bootId);
    if (rawRedacted && Object.hasOwn(rawRedacted, 'radar_params')) {
      const check = validateRadarParamsSnapshot(rawRedacted.radar_params, {
        configuredModel,
        baseline: trusted
          ? { trustedBootId: trusted.bootId, trustedReadMs: trusted.readMs, currentBootId: bootId }
          : { currentBootId: bootId },
      });
      if (check.ok && devKey && bootId) {
        const acceptedParams = clone(rawRedacted.radar_params);
        this.radarParamsBaselines.delete(devKey);
        this.radarParamsBaselines.set(devKey, {
          bootId,
          readMs: check.readMs,
          trustedParams: clone(acceptedParams),
        });
        this.pruneRadarBaselines(devKey);
        nextStatus.radar_params = acceptedParams;
      } else if (trusted) {
        // Keep last trusted params for display when incoming snapshot is stale or invalid.
        nextStatus.radar_params = clone(trusted.trustedParams);
      } else {
        nextStatus.radar_params = clone(rawRedacted.radar_params);
      }
    } else if (trusted && !Object.hasOwn(nextStatus, 'radar_params')) {
      nextStatus.radar_params = clone(trusted.trustedParams);
    }
    this.status = nextStatus;
    this.applyRadarFirmwareStatus(nextStatus);
    return { applied: true, status: this.status, rawStatus: rawRedacted };
  }

  async refreshStatus(owner = null, options = {}) {
    const run = owner
      ? () => this.call(() => owner.client.request(CODE.STATUS_GET, {}), true, () => this.ownsSend(owner))
      : () => this.call(() => this.client.request(CODE.STATUS_GET, {}));
    const frame = await run();
    if (owner && !this.ownsSend(owner)) return options.withRaw ? { status: null, rawStatus: null } : null;
    if (!frame.json || frame.json.ok !== true) {
      const code = frame.json && frame.json.error ? frame.json.error.code : 'status_rejected';
      throw new Error(code);
    }
    const res = this.applyStatusSnapshot(frame.json.result, {
      merge: false,
      client: owner ? owner.client : this.client,
      generation: owner ? owner.generation : this.generation,
      bootId: owner ? owner.bootId : this.bootId,
      identity: this.identity,
    });
    this.syncDataLayers();
    this.emit();
    return options.withRaw ? { status: res.status, rawStatus: res.rawStatus } : res.status;
  }

  clearWifiTimer() {
    if (this.wifiTimer != null) this.clock.clearTimeout(this.wifiTimer);
    this.wifiTimer = null;
  }

  async refreshHardware() {
    const owner = { client: this.client, generation: this.generation, bootId: this.bootId };
    if (!this.wifiOwned(owner.generation, owner.bootId)) return;
    for (const code of [CODE.DEVICE_INFO, CODE.STATUS_GET]) {
      const frame = await this.ownedRequest(owner, code, {});
      if (!this.wifiOwned(owner.generation, owner.bootId) || this.client !== owner.client) return;
      if (frame.json?.ok) {
        if (code === CODE.DEVICE_INFO) this.mergeDeviceInfo(frame.json.result);
        else {
          this.applyStatusSnapshot(frame.json.result, {
            merge: false,
            client: owner.client,
            generation: owner.generation,
            bootId: owner.bootId,
            identity: this.identity,
          });
          this.syncDataLayers();
        }
        this.emit();
      }
    }
    if (this.wifiOwned(owner.generation, owner.bootId) && this.client === owner.client) await this.refreshWifi();
  }

  mergeDeviceInfo(info) {
    // HELLO remains the identity authority used by pending-write protection.
    if (!info || info.device_id !== this.identity?.device_id || info.boot_id !== this.bootId) return;
    const details = {};
    for (const key of ['chip_model','temperature_c','mac_address','host_protocol','build_profile','git_sha','release_channel','radar_firmware_version']) {
      if (Object.hasOwn(info,key)) details[key] = info[key];
    }
    if (Object.hasOwn(details, 'radar_firmware_version')) {
      details.radar_firmware_version = normalizeRadarFirmware(details.radar_firmware_version);
      this.radarFirmwareRefreshEligible = details.radar_firmware_version == null;
    }
    this.identity = { ...this.identity, ...redact(details) };
  }

  wifiOwned(generation, bootId) {
    return Boolean(this.client && this.client.sessionLive && this.generation === generation && this.client.bootId === bootId);
  }

  scheduleWifiFollow() {
    this.clearWifiTimer();
    const task = this.wifiTask;
    if (!task || task.phase === 'succeeded' || task.phase === 'failed' || task.phase === 'querying') return;
    if (!task.jobId && !task.opId) return;
    if (!this.wifiOwned(this.generation, task.bootId)) {
      this.wifiTask = { ...task, phase: 'unknown', reason: 'session_changed' };
      this.emit();
      return;
    }
    if (this.now() >= task.followUntil) {
      this.wifiTask = Object.assign({}, task, { phase: 'unknown', reason: 'follow_timeout' });
      this.emit();
      return;
    }
    const generation = this.generation;
    const bootId = task.bootId;
    this.wifiTimer = this.clock.setTimeout(() => {
      this.wifiTimer = null;
      if (this.generation === generation && this.wifiTask?.opId === task.opId) {
        this.followWifi(generation, bootId).catch(() => {});
      }
    }, 1000);
  }

  async followWifi(generation, bootId) {
    const task = this.wifiTask;
    if (!task || task.bootId !== bootId || this.generation !== generation) return { ok: false, reason: 'not_current' };
    if (!this.wifiOwned(generation, bootId)) {
    this.clearWifiTimer();
      this.wifiTask = Object.assign({}, task, { phase: 'unknown', reason: 'session_changed' });
      this.emit();
      return { ok: false, reason: 'session_changed' };
    }
    if (this.client.inflight && this.client.inflight()) {
      this.scheduleWifiFollow();
      return { ok: false, reason: 'rpc_inflight' };
    }
    this.wifiTask = Object.assign({}, task, { polls: (task.polls || 0) + 1, phase: 'querying' });
    this.emit();
    try {
      const selector = task.jobId ? { job_id: task.jobId } : { op_id: task.opId };
      const owner = { client: this.client, generation, bootId };
      const frame = await this.ownedRequest(owner, CODE.JOB_GET, selector);
      if (!this.wifiOwned(generation, bootId) || !this.wifiTask || this.wifiTask.opId !== task.opId) return { ok: false, reason: 'session_changed' };
      if (!frame || !frame.json || frame.json.ok !== true) {
        this.wifiTask = Object.assign({}, this.wifiTask, { phase: 'accepted', reason: 'checking_result' });
        this.scheduleWifiFollow();
        this.emit();
        return { ok: false, reason: 'job_get_failed' };
      }
      const job = frame.json.result || {};
      const sameOp = !task.opId || job.op_id === task.opId;
      const sameJob = !task.jobId || job.job_id === task.jobId;
      const sameAction = !job.action_id || job.action_id === 'wifi.provision' || job.action_id === 'unknown';
      if (!job.job_id || job.state === 'unknown' || !sameOp || !sameJob || !sameAction) {
        this.wifiTask = Object.assign({}, this.wifiTask, { phase: 'accepted', reason: 'checking_result' });
        this.scheduleWifiFollow();
        this.emit();
        return { ok: true, found: false };
      }
      this.jobs = mergeJob(this.jobs, Object.assign({}, job, { verified: job.state === 'succeeded' }));
      const terminal = job.state === 'succeeded' || job.state === 'failed';
      this.wifiTask = { ...this.wifiTask, opId: job.op_id || task.opId, jobId: job.job_id, phase: terminal ? job.state : 'accepted', bootId, reason: job.error?.code || job.error?.message || null };
      if (terminal) {
    this.clearWifiTimer();
        this.emit();
        await this.refreshWifi();
      } else this.scheduleWifiFollow();
      this.emit();
      return { ok: true, found: true, state: job.state };
    } catch (error) {
      if (this.wifiTask && this.wifiTask.opId === task.opId && this.wifiOwned(generation, bootId) && !['succeeded', 'failed'].includes(this.wifiTask.phase)) {
        this.wifiTask = Object.assign({}, this.wifiTask, { phase: 'accepted', reason: 'checking_result' });
        this.scheduleWifiFollow();
        this.emit();
      } else if (this.generation === generation && this.wifiTask?.opId === task.opId && !['succeeded', 'failed'].includes(this.wifiTask.phase)) {
    this.clearWifiTimer();
        this.wifiTask = { ...this.wifiTask, phase: 'unknown', reason: 'session_changed' };
        this.emit();
      }
      return { ok: false, reason: 'job_get_failed' };
    }
  }

  queryWifiTask() {
    const task = this.wifiTask;
    if (!task || (!task.jobId && !task.opId)) return Promise.resolve({ ok: false, reason: 'nothing_to_query' });
    if (task.phase === 'querying') return Promise.resolve({ ok: false, reason: 'provision_busy' });
    this.clearWifiTimer();
    this.wifiTask = Object.assign({}, task, { polls: 0, reason: null, followUntil: this.now() + WIFI_FOLLOW_MS });
    return this.followWifi(this.generation, task.bootId);
  }

  async refreshWifi() {
    const generation = this.generation;
    const bootId = this.client ? this.client.bootId : null;
    if (!this.client || !this.client.sessionLive) {
      this.wifi = Object.assign({}, this.wifi || {}, { state: this.wifi && this.wifi.state ? this.wifi.state : 'unknown', current: false, historical: true });
      this.emit();
      return this.wifi;
    }
    if (this.client.inflight && this.client.inflight()) return { ok: false, reason: 'rpc_inflight', state: this.wifi && this.wifi.state };
    const owner = { client: this.client, generation, bootId };
    try {
      const frame = await this.ownedRequest(owner, CODE.WIFI_STATUS, {});
      if (!this.wifiOwned(generation, bootId)) return this.wifi;
      if (!frame || !frame.json) this.wifi = { state: 'unknown', current: false, bootId, read: 'no_response' };
      else if (frame.json.ok === true) {
        const result = redact(frame.json.result) || {};
        this.wifi = Object.assign({}, result, { state: result.state || 'unknown', current: true, historical: false, bootId, read: 'ok' });
      } else {
        const code = frame.json.error && frame.json.error.code;
        this.wifi = { state: code === 'UNSUPPORTED' ? 'unsupported' : 'unknown', current: code === 'UNSUPPORTED', historical: false, bootId, read: code || 'failed' };
      }
    } catch (error) {
      if (error && error.sent === false) return { ok: false, reason: 'session_changed', sent: false };
      if (!this.wifiOwned(generation, bootId)) return this.wifi;
      const reason = error && error.message === 'rpc_inflight' ? 'rpc_inflight' : 'failed';
      if (reason === 'rpc_inflight') return { ok: false, reason, state: this.wifi && this.wifi.state };
      this.wifi = { state: 'unknown', current: false, historical: false, bootId, read: 'failed' };
    }
    this.emit();
    return this.wifi;
  }

  async scanWifi() {
    if (!this.client?.sessionLive) return { ok: false, reason: 'offline' };
    if (this.wifiScan?.phase === 'scanning' || (this.wifiTask && !['succeeded','failed'].includes(this.wifiTask.phase))) return { ok: false, reason: 'provision_busy' };
    if (this.capabilities.some(item => ['wifi','wifi.scan'].includes(item.id) && item.supported === false)) {
      this.wifiScan = { phase: 'failed', reason: 'UNSUPPORTED', items: [] };
      this.emit();
      return { ok: false, reason: 'UNSUPPORTED' };
    }
    if (this.client.inflight()) return { ok: false, reason: 'rpc_inflight' };
    const owner = { client: this.client, generation: this.generation, bootId: this.bootId };
    const opId = newOpId();
    const owned = () => this.client === owner.client && this.wifiOwned(owner.generation, owner.bootId) && this.wifiScan?.opId === opId;
    this.wifiScan = { phase: 'scanning', opId, items: [], reason: null };
    this.emit();
    const read = async (code, body) => {
      // Only reads may wait/retry around another RPC. Never replay WIFI_SCAN.
      for (let attempt = 0; attempt < 4; attempt++) {
        if (!owned()) throw new Error('session_changed');
        if (owner.client.inflight()) { await this.wait(350); continue; }
        try { return await this.ownedRequest(owner, code, body); }
        catch (error) { if (error.message !== 'rpc_inflight') throw error; }
      }
      throw new Error('rpc_inflight');
    };
    const result = frame => {
      if (!frame?.json?.ok) throw new Error(frame?.json?.error?.code || 'scan_failed');
      return frame.json.result;
    };
    try {
      const started = result(await this.ownedRequest(owner, CODE.WIFI_SCAN, { op_id: opId }, { retry: false }));
      if (!owned()) return { ok: false, reason: 'session_changed' };
      if (!started?.job_id) throw new Error('invalid_scan_job');
      this.wifiScan.jobId = started.job_id;
      let complete = false;
      for (let poll = 0; poll < 20; poll++) {
        const job = result(await read(CODE.JOB_GET, { job_id: started.job_id }));
        if (job.job_id !== started.job_id || job.op_id !== opId || job.action_id !== 'wifi.scan') throw new Error('invalid_scan_job');
        if (job.state === 'failed') throw new Error(job.error?.code || 'scan_failed');
        if (job.state === 'succeeded') { complete = true; break; }
        await this.wait(700);
      }
      if (!complete) throw new Error('scan_timeout');
      const items = [], seen = new Set();
      let cursor = null, truncated = false;
      for (let page = 0; page < 64; page++) {
        const data = result(await read(CODE.WIFI_SCAN_RESULTS, { job_id: started.job_id, cursor }));
        if (!Array.isArray(data.items)) throw new Error('invalid_scan_results');
        items.push(...data.items);
        truncated ||= data.truncated === true;
        if (items.length > 64) throw new Error('invalid_scan_results');
        cursor = data.next_cursor;
        if (!cursor) break;
        if (seen.has(cursor) || page === 63) throw new Error('invalid_scan_cursor');
        seen.add(cursor);
      }
      if (!owned()) return { ok: false, reason: 'session_changed' };
      this.wifiScan = { ...this.wifiScan, phase: 'ready', items: items.filter(item => typeof item.ssid === 'string' && item.ssid.length > 0).sort((a,b) => b.rssi_dbm-a.rssi_dbm), truncated };
      this.emit();
      await this.refreshWifi();
      return { ok: true };
    } catch (error) {
      if (!owned()) return { ok: false, reason: 'session_changed' };
      this.wifiScan = { ...this.wifiScan, phase: 'failed', reason: error.message, items: [] };
      this.emit();
      return { ok: false, reason: error.message };
    }
  }

  async provisionWifi(input) {
    if (this.wifiScan?.phase === 'scanning') return { ok: false, reason: 'provision_busy' };
    if (this.save.phase === SAVE.unknown) return { ok: false, reason: 'pending_save' };
    if (this.wifi && this.wifi.state === 'unsupported' && this.wifi.current) return { ok: false, reason: 'unsupported' };
    if (this.wifiTask && (this.wifiTask.phase === 'submitting' || this.wifiTask.phase === 'accepted' || this.wifiTask.phase === 'running' || this.wifiTask.phase === 'querying' || (this.wifiTask.phase === 'unknown' && (this.wifiTask.opId || this.wifiTask.jobId)))) {
      return { ok: false, reason: 'provision_busy' };
    }
    if (!this.client || !this.client.sessionLive) return { ok: false, reason: 'offline' };
    if (this.client.inflight && this.client.inflight()) return { ok: false, reason: 'rpc_inflight' };
    const body = { ssid: input && input.ssid, auth: input && input.auth ? input.auth : 'wpa2_psk', password: input && input.password };
    const issue = wifiPasswordIssue(body);
    if (issue) return { ok: false, reason: issue.code || 'invalid_argument' };
    const opId = newOpId();
    const generation = this.generation;
    const bootId = this.client.bootId;
    this.wifiTask = { opId, jobId: null, phase: 'submitting', bootId, polls: 0, sent: false, followUntil: this.now() + WIFI_FOLLOW_MS };
    this.emit();
    const owner = { client: this.client, generation, bootId };
    try {
      const frame = await this.ownedRequest(owner, CODE.WIFI_PROVISION, {
        op_id: opId,
        ssid: body.ssid,
        auth: body.auth,
        password: body.password,
      }, { timeoutMs: 2000, retry: false });
      if (!this.wifiOwned(generation, bootId) || !this.wifiTask || this.wifiTask.opId !== opId) return { ok: false, reason: 'session_changed' };
      if (!frame || !frame.json || frame.json.ok !== true) {
        const code = frame && frame.json && frame.json.error ? frame.json.error.code : 'provision_failed';
        this.wifiTask = Object.assign({}, this.wifiTask, { phase: 'failed', reason: code });
        this.emit();
        return { ok: false, reason: code };
      }
      const jobId = frame.json.result && frame.json.result.job_id;
      this.jobs = mergeJob(this.jobs, { job_id: jobId, op_id: opId, action_id: 'wifi.provision', state: 'accepted', verified: false });
      this.wifiTask = Object.assign({}, this.wifiTask, { jobId, phase: 'accepted' });
      this.emit();
      this.scheduleWifiFollow();
      return { ok: true, accepted: true, connected: false, job_id: jobId, op_id: opId };
    } catch (error) {
      if (error && error.sent === false) {
        if (this.wifiTask && this.wifiTask.opId === opId) this.wifiTask = null;
        this.emit();
        return { ok: false, reason: 'session_changed', sent: false };
      }
      if (!this.wifiTask || this.wifiTask.opId !== opId || !this.wifiOwned(generation, bootId)) return { ok: false, reason: 'session_changed', sent: true };
      const message = error && error.message;
      if (message === 'rpc_inflight' || message === 'offline') {
        this.wifiTask = null;
        this.emit();
        return { ok: false, reason: message === 'rpc_inflight' ? 'rpc_inflight' : 'offline' };
      }
      // The write may have reached the device. Recover by op_id using reads;
      // never replay WIFI_PROVISION with credentials.
      this.wifiTask = { ...this.wifiTask, phase: 'accepted', reason: 'checking_result' };
      this.scheduleWifiFollow();
      this.emit();
      return { ok: false, following: true, reason: 'checking_result' };
    }
  }

  async setRadarEngineering(enabled) {
    return this.runRadarOp('radar.eng_mode', { enabled: Boolean(enabled) });
  }

  async readRadarParams() {
    const res = await this.runRadarOp('radar.params_read', {});
    if (res?.ok && this.radarAbandoned) {
      this.radarAbandoned = false;
      this.emit();
    }
    return res;
  }

  getPendingRadarWrite(devKey = radarOpKey(this.identity)) {
    if (!devKey) return null;
    const cur = this.pendingRadarOps.get(devKey);
    return cur || null;
  }

  createPendingRadarWrite(owner, record) {
    if (!owner || !record || record.actionId !== 'radar.params_set') return false;
    if (!record.deviceKey || !record.opId || !Number.isInteger(record.txSeq)) return false;
    if (!hasExpectedRadarParams(record.expectedParams)) return false;
    if (!this.ownsSend(owner)) return false;
    if (radarOpKey(this.identity) !== owner.deviceKey || normalizedRadarModel(this.identity) !== owner.configuredModel) {
      return false;
    }
    if (this.pendingRadarOps.has(owner.deviceKey)) return false;
    this.pendingRadarOps.set(owner.deviceKey, clone(record));
    return true;
  }

  transitionPendingRadarWrite(devKey, expectedOpId, expectedTxSeq, nextState, patch = {}) {
    if (!devKey || !expectedOpId) return null;
    if (nextState !== 'running' && nextState !== 'unknown') return null;
    const cur = this.pendingRadarOps.get(devKey);
    if (!sameTxRecord(cur, expectedOpId, expectedTxSeq)) return null;
    if (nextState === 'running' && cur.state !== 'running') return cur;
    const next = Object.assign({}, cur, clone(patch), {
      actionId: cur.actionId,
      opId: cur.opId,
      txSeq: cur.txSeq,
      deviceKey: cur.deviceKey,
      configuredModel: cur.configuredModel,
      expectedParams: clone(cur.expectedParams),
      baseValues: clone(cur.baseValues),
      prevReadMs: cur.prevReadMs ?? null,
      prevBootId: cur.prevBootId ?? null,
      state: nextState,
    });
    if (patch.jobId == null && cur.jobId != null) next.jobId = cur.jobId;
    this.pendingRadarOps.set(devKey, next);
    return next;
  }

  clearPendingRadarWrite(devKey, expectedOpId, expectedTxSeq = null) {
    if (!devKey || !expectedOpId) return false;
    const cur = this.pendingRadarOps.get(devKey);
    if (!sameTxRecord(cur, expectedOpId, expectedTxSeq)) return false;
    this.pendingRadarOps.delete(devKey);
    return true;
  }

  savePendingRadarOp(op, devKey, expectedOpId = op?.opId, expectedTxSeq = op?.txSeq ?? null) {
    if (!devKey) return;
    if (op && op.actionId === 'radar.params_set' && (op.state === 'unknown' || op.state === 'running')) {
      this.transitionPendingRadarWrite(devKey, expectedOpId, expectedTxSeq, op.state, {
        ...(op.jobId !== undefined ? { jobId: op.jobId } : {}),
        ...(op.reason !== undefined ? { reason: op.reason } : {}),
      });
    } else if (expectedOpId) {
      this.clearPendingRadarWrite(devKey, expectedOpId, expectedTxSeq);
    }
  }

  async setRadarParams(params, baseValues = null) {
    const p = params ? clone(params) : {};
    if (!hasExpectedRadarParams(p)) {
      return { ok: false, reason: 'empty_params' };
    }
    const base = buildRadarParamsBasePayload(baseValues, p);
    if (base && !p.base) p.base = base;
    this.radarAbandoned = false;
    return this.runRadarOp('radar.params_set', p, { baseValues });
  }

  abandonRadarOp() {
    const devKey = radarOpKey(this.identity);
    const pending = this.getPendingRadarWrite(devKey);
    if (pending) {
      this.clearPendingRadarWrite(pending.deviceKey, pending.opId, pending.txSeq ?? null);
    } else if (devKey && this.radarOp?.actionId === 'radar.params_set' && this.radarOp?.state === 'unknown' && this.radarOp.opId) {
      this.clearPendingRadarWrite(devKey, this.radarOp.opId, this.radarOp.txSeq ?? null);
    }
    this.radarOp = null;
    this.radarAbandoned = Boolean(devKey);
    this.emit();
    return { ok: true };
  }

  async recoverRadarOp() {
    const devKey = radarOpKey(this.identity);
    const configuredModel = normalizedRadarModel(this.identity);
    const pending = this.getPendingRadarWrite(devKey);
    if (!pending || pending.state !== 'unknown' || pending.actionId !== 'radar.params_set') {
      return { ok: false, reason: 'no_pending_radar_op' };
    }
    if ((pending.deviceKey && devKey && pending.deviceKey !== devKey)
      || (pending.configuredModel && configuredModel && pending.configuredModel !== configuredModel)) {
      return { ok: false, reason: 'wrong_device' };
    }
    if (!this.client || !this.client.sessionLive || this.layers.protocol !== 'online') {
      return { ok: false, reason: 'offline' };
    }
    const pendingTxSeq = pending.txSeq ?? null;
    if (!hasExpectedRadarParams(pending.expectedParams)) {
      const nextOp = this.transitionPendingRadarWrite(
        devKey,
        pending.opId,
        pendingTxSeq,
        'unknown',
        { reason: 'missing_expected_params' },
      ) || pending;
      this.radarOp = clone(nextOp);
      this.emit();
      return { ok: false, unknown: true, indeterminate: true, reason: 'missing_expected_params' };
    }
    const recoveryId = ++this.radarRecoverySeq;
    const trustedAtStart = this.trustedRadarBaseline(devKey, this.bootId);
    const beforeReadMs = trustedAtStart ? trustedAtStart.readMs : null;
    const owner = {
      recoveryId,
      client: this.client,
      generation: this.generation,
      sessionId: this.sessionId,
      bootId: this.bootId,
      deviceKey: devKey,
      configuredModel,
      pendingOpId: pending.opId,
      pendingTxSeq,
      beforeReadMs,
      prevReadMs: pending.prevReadMs ?? null,
      prevBootId: pending.prevBootId ?? null,
    };
    const ownsRecovery = () => {
      const cur = this.pendingRadarOps.get(owner.deviceKey);
      return Boolean(
        this.radarRecoverySeq === owner.recoveryId
        && this.client === owner.client
        && this.generation === owner.generation
        && this.client?.sessionLive
        && this.client?.sessionId === owner.sessionId
        && this.client?.bootId === owner.bootId
        && this.layers.protocol === 'online'
        && radarOpKey(this.identity) === owner.deviceKey
        && normalizedRadarModel(this.identity) === owner.configuredModel
        && sameTxRecord(cur, owner.pendingOpId, owner.pendingTxSeq)
        && cur.state === 'unknown'
      );
    };
    const read = await this.runRadarOp('radar.params_read', {}, { recovery: true });
    if (!ownsRecovery()) {
      return { ok: false, unknown: true, reason: 'session_changed' };
    }
    const readJob = read?.job;
    const validReadJob = Boolean(
      read?.ok
      && readJob
      && readJob.state === 'succeeded'
      && typeof readJob.job_id === 'string' && readJob.job_id.length > 0
      && typeof readJob.op_id === 'string' && readJob.op_id === read.opId
      && readJob.action_id === 'radar.params_read'
    );
    const liveTrusted = this.trustedRadarBaseline(owner.deviceKey, owner.bootId);
    const verdict = validateRadarReadback({
      status: read?.rawStatus ?? null,
      expected: pending.expectedParams,
      configuredModel: owner.configuredModel,
      baseline: {
        beforeBootId: owner.bootId,
        beforeReadMs: owner.beforeReadMs,
        trustedBootId: liveTrusted?.bootId ?? null,
        trustedReadMs: liveTrusted?.readMs ?? null,
        prevReadMs: owner.prevReadMs,
        prevBootId: owner.prevBootId,
        currentBootId: owner.bootId,
      },
      validReadJob,
    });
    if (verdict.verdict === 'INDETERMINATE') {
      const reason = read?.ok ? verdict.reason : (read?.reason || verdict.reason);
      const nextOp = this.transitionPendingRadarWrite(
        owner.deviceKey,
        owner.pendingOpId,
        owner.pendingTxSeq,
        'unknown',
        { reason },
      );
      if (nextOp) {
        this.radarOp = clone(nextOp);
        this.emit();
      }
      return { ok: false, unknown: true, indeterminate: true, reason };
    }
    const cleared = this.clearPendingRadarWrite(owner.deviceKey, owner.pendingOpId, owner.pendingTxSeq);
    if (!cleared) {
      return { ok: false, unknown: true, reason: 'session_changed' };
    }
    if (verdict.verdict === 'MISMATCH') {
      const nextOp = {
        actionId: pending.actionId,
        opId: pending.opId,
        txSeq: owner.pendingTxSeq,
        jobId: pending.jobId || null,
        deviceKey: owner.deviceKey,
        configuredModel: owner.configuredModel,
        state: 'failed',
        reason: 'READBACK_MISMATCH',
        reconciled: false,
        actualValues: clone(verdict.values),
      };
      this.radarOp = nextOp;
      this.emit();
      return { ok: false, matched: false, reason: 'READBACK_MISMATCH', values: clone(verdict.values) };
    }
    this.radarAbandoned = false;
    this.lastCommittedRadarWrite = {
      seq: ++this.radarWriteCommitSeq,
      opId: pending.opId,
      txSeq: owner.pendingTxSeq,
      jobId: pending.jobId || null,
      deviceKey: owner.deviceKey,
      model: owner.configuredModel,
      expectedParams: clone(pending.expectedParams),
      values: clone(verdict.values),
      readMs: verdict.readMs,
      reconciled: true,
    };
    const nextOp = {
      actionId: pending.actionId,
      opId: pending.opId,
      txSeq: owner.pendingTxSeq,
      jobId: pending.jobId || null,
      deviceKey: owner.deviceKey,
      configuredModel: owner.configuredModel,
      state: 'succeeded',
      reason: null,
      verified: true,
      reconciled: true,
    };
    this.radarOp = nextOp;
    this.emit();
    return { ok: true, matched: true, reconciled: true, values: clone(verdict.values) };
  }

  async runRadarOp(actionId, params = {}, options = {}) {
    if (!this.client || !this.client.sessionLive || this.layers.protocol !== 'online') {
      return { ok: false, reason: 'offline' };
    }
    const devKey = radarOpKey(this.identity);
    const configuredModel = normalizedRadarModel(this.identity);
    const isWrite = actionId === 'radar.params_set';
    if (isWrite && !options.recovery) {
      if (!devKey) return { ok: false, reason: 'missing_device_identity' };
      const pending = this.getPendingRadarWrite(devKey);
      if ((pending && (pending.state === 'unknown' || pending.state === 'running'))
        || (this.radarOp?.state === 'unknown' && this.radarOp.actionId === 'radar.params_set')) {
        return { ok: false, reason: 'pending_radar_write' };
      }
      if (!hasExpectedRadarParams(params)) {
        return { ok: false, reason: 'empty_params' };
      }
    }
    const flow = this.beginFlow('radarOp');
    if (!flow.ok) return { ok: false, reason: flow.reason };
    const flowId = flow.id;
    const owner = Object.assign(this.captureSend(flowId), { deviceKey: devKey, configuredModel });
    const opId = newOpId();
    const txSeq = isWrite ? ++this.radarTxSeq : null;
    const expectedParams = isWrite ? clone(params) : null;
    const baseValues = isWrite && options.baseValues ? clone(options.baseValues) : null;
    const trustedAtStart = this.trustedRadarBaseline(owner.deviceKey, owner.bootId);
    const prevReadMs = trustedAtStart ? trustedAtStart.readMs : null;
    const prevBootId = owner.bootId ?? null;
    const startedAtMs = this.now();
    const makePending = (state, reason, jobId = null, sent = false) => ({
      actionId,
      opId,
      txSeq,
      jobId,
      deviceKey: owner.deviceKey,
      configuredModel: owner.configuredModel,
      expectedParams: clone(expectedParams),
      baseValues: clone(baseValues),
      prevReadMs,
      prevBootId,
      state,
      reason,
      sent,
      startedAtMs,
    });
    const sameSession = () => this.generation === owner.generation && this.client === owner.client;
    const recordUnknown = (jobId, reason, sent = true) => {
      const nextOp = isWrite
        ? this.transitionPendingRadarWrite(owner.deviceKey, opId, txSeq, 'unknown', {
            ...(jobId != null ? { jobId } : {}),
            reason,
            sent,
          })
        : makePending('unknown', reason, jobId, sent);
      if (sameSession() && (!options.recovery || actionId !== 'radar.params_read') && (!isWrite || nextOp)) {
        this.radarOp = nextOp;
        this.emit();
      }
      return nextOp;
    };
    const recordFailed = (jobId, reason) => {
      if (isWrite) {
        this.clearPendingRadarWrite(owner.deviceKey, opId, txSeq);
        if (sameSession() && this.lastCommittedRadarWrite?.opId === opId) this.lastCommittedRadarWrite = null;
      }
      const nextOp = {
        actionId,
        opId,
        txSeq,
        jobId,
        state: 'failed',
        reason,
        deviceKey: owner.deviceKey,
        configuredModel: owner.configuredModel,
      };
      if (sameSession() && (!options.recovery || actionId !== 'radar.params_read')) {
        this.radarOp = nextOp;
        this.emit();
      }
      return nextOp;
    };
    if (!options.recovery || actionId !== 'radar.params_read') {
      this.radarOp = isWrite
        ? makePending('running', null, null, false)
        : { actionId, opId, jobId: null, state: 'running', reason: null, deviceKey: owner.deviceKey };
      this.emit();
    }
    const now = this.now();
    this.rpcAt = (this.rpcAt || []).filter((at) => now - at < 1000);
    if (this.rpcAt.length >= 8) await this.pace();
    else this.rpcAt.push(now);
    try {
      if (!this.ownsSend(owner)) {
        if (sameSession()) recordFailed(null, 'session_changed');
        return { ok: false, reason: 'session_changed' };
      }
      let frame;
      try {
        frame = await this.sendWhenIdle(owner, async (client) => {
          if (isWrite && !this.createPendingRadarWrite(owner, makePending('running', 'write_in_flight', null, true))) {
            throw unsent('pending_radar_write');
          }
          try {
            return await client.request(CODE.ACTION_START, {
              action_id: actionId,
              op_id: opId,
              params,
              confirm: null,
            });
          } catch (err) {
            if (isWrite && err && err.sent === false) {
              this.clearPendingRadarWrite(owner.deviceKey, opId, txSeq);
            }
            throw err;
          }
        });
      } catch (error) {
        if (error && error.sent === false) {
          const reason = error.code || error.message || 'unsent';
          recordFailed(null, reason);
          return { ok: false, reason };
        }
        const reason = error?.code || error?.message || 'unconfirmed';
        if (isWrite) {
          recordUnknown(null, reason, true);
          return { ok: false, unknown: true, reason };
        }
        recordFailed(null, reason);
        return { ok: false, reason };
      }
      if (!this.ownsSend(owner)) {
        if (isWrite) {
          recordUnknown(null, 'session_changed', true);
          return { ok: false, unknown: true, reason: 'session_changed' };
        }
        if (sameSession()) recordFailed(null, 'session_changed');
        return { ok: false, reason: 'session_changed' };
      }
      const body = frame && frame.json;
      if (!body || body.ok !== true || !body.result?.job_id) {
        const reason = body?.error?.code || 'action_failed';
        recordFailed(null, reason);
        return { ok: false, reason };
      }
      const jobId = body.result.job_id;
      if (isWrite) {
        const updated = this.transitionPendingRadarWrite(owner.deviceKey, opId, txSeq, 'running', { jobId, sent: true });
        if (!updated) {
          return { ok: false, unknown: true, reason: 'session_changed' };
        }
        this.radarOp = clone(updated);
      } else if (!options.recovery || actionId !== 'radar.params_read') {
        this.radarOp = { actionId, opId, jobId, state: 'running', reason: null, deviceKey: owner.deviceKey };
      }
      this.emit();
      let jobIdentityMismatch = false;
      for (let i = 0; i < 60; i += 1) {
        if (!this.ownsSend(owner)) {
          if (isWrite) {
            recordUnknown(jobId, 'session_changed', true);
            return { ok: false, unknown: true, reason: 'session_changed' };
          }
          if (sameSession()) recordFailed(jobId, 'session_changed');
          return { ok: false, reason: 'session_changed' };
        }
        let polled;
        try {
          polled = await this.ownedRequest(owner, CODE.JOB_GET, { job_id: jobId });
        } catch (error) {
          const reason = error?.message || 'poll_failed';
          if (isWrite) {
            recordUnknown(jobId, reason, true);
            return { ok: false, unknown: true, reason };
          }
          if (sameSession()) recordFailed(jobId, reason);
          return { ok: false, reason };
        }
        if (!this.ownsSend(owner)) {
          if (isWrite) {
            recordUnknown(jobId, 'session_changed', true);
            return { ok: false, unknown: true, reason: 'session_changed' };
          }
          if (sameSession()) recordFailed(jobId, 'session_changed');
          return { ok: false, reason: 'session_changed' };
        }
        const job = polled?.json?.ok ? polled.json.result : null;
        if (job && job.job_id) {
          const jobMatches = job.job_id === jobId
            && typeof job.op_id === 'string' && job.op_id === opId
            && typeof job.action_id === 'string' && job.action_id === actionId;
          if (!jobMatches) {
            if (job.job_id === jobId && (job.state === 'succeeded' || job.state === 'failed')) {
              jobIdentityMismatch = true;
            }
            await this.wait(200);
            continue;
          }
          this.jobs = mergeJob(this.jobs, job);
          if (job.state === 'succeeded') {
            if ((actionId === 'radar.params_set' || actionId === 'radar.eng_mode') &&
                (job.result?.verified !== true || job.result?.verification !== 'readback')) {
              recordFailed(jobId, 'unverified_result');
              return { ok: false, reason: 'unverified_result', job };
            }
            let syncedStatus;
            let syncedRawStatus;
            try {
              const syncRes = await this.refreshStatus(owner, { withRaw: true });
              syncedStatus = syncRes?.status ?? null;
              syncedRawStatus = syncRes?.rawStatus ?? null;
            } catch (error) {
              const reason = error?.message || 'status_sync_failed';
              if (isWrite) {
                recordUnknown(jobId, reason, true);
                return { ok: false, unknown: true, reason, job };
              }
              recordFailed(jobId, reason);
              return { ok: false, reason, job };
            }
            if (!this.ownsSend(owner)) {
              if (isWrite) {
                recordUnknown(jobId, 'session_changed', true);
                return { ok: false, unknown: true, reason: 'session_changed' };
              }
              if (sameSession()) recordFailed(jobId, 'session_changed');
              return { ok: false, reason: 'session_changed' };
            }
            if (isWrite) {
              const liveTrusted = this.trustedRadarBaseline(owner.deviceKey, owner.bootId);
              const verdict = validateRadarReadback({
                status: syncedRawStatus,
                expected: expectedParams,
                configuredModel: owner.configuredModel,
                baseline: {
                  beforeBootId: owner.bootId,
                  beforeReadMs: prevReadMs,
                  trustedBootId: liveTrusted?.bootId ?? null,
                  trustedReadMs: liveTrusted?.readMs ?? null,
                  prevReadMs,
                  prevBootId,
                  currentBootId: owner.bootId,
                },
                validReadJob: true,
              });
              if (verdict.verdict === 'INDETERMINATE') {
                recordUnknown(jobId, verdict.reason, true);
                return { ok: false, unknown: true, indeterminate: true, reason: verdict.reason, job };
              }
              if (verdict.verdict === 'MISMATCH') {
                recordFailed(jobId, 'status_readback_mismatch');
                return { ok: false, reason: 'status_readback_mismatch', job };
              }
              const cleared = this.clearPendingRadarWrite(owner.deviceKey, opId, txSeq);
              if (!cleared) {
                return { ok: false, unknown: true, reason: 'session_changed' };
              }
              this.lastCommittedRadarWrite = {
                seq: ++this.radarWriteCommitSeq,
                opId,
                txSeq,
                jobId,
                deviceKey: owner.deviceKey,
                model: owner.configuredModel,
                expectedParams: clone(expectedParams),
                values: clone(verdict.values),
                readMs: verdict.readMs,
                reconciled: false,
              };
            } else if (actionId === 'radar.params_read' && !options.recovery) {
              const liveTrusted = this.trustedRadarBaseline(owner.deviceKey, owner.bootId);
              const rawRadarParams = syncedRawStatus && Object.hasOwn(syncedRawStatus, 'radar_params')
                ? syncedRawStatus.radar_params
                : null;
              const readCheck = validateRadarParamsSnapshot(rawRadarParams, {
                configuredModel: owner.configuredModel,
                baseline: {
                  beforeBootId: owner.bootId,
                  beforeReadMs: prevReadMs,
                  trustedBootId: liveTrusted?.bootId ?? null,
                  trustedReadMs: liveTrusted?.readMs ?? null,
                  currentBootId: owner.bootId,
                },
              });
              if (!readCheck.ok) {
                recordFailed(jobId, readCheck.reason);
                return {
                  ok: false,
                  opId,
                  reason: readCheck.reason,
                  job,
                  generation: owner.generation,
                  deviceKey: owner.deviceKey,
                  bootId: owner.bootId,
                  configuredModel: owner.configuredModel,
                };
              }
            }
            if (!options.recovery || actionId !== 'radar.params_read') {
              this.radarOp = {
                actionId,
                opId,
                ...(isWrite ? { txSeq } : {}),
                jobId,
                state: 'succeeded',
                reason: null,
                verified: isWrite || actionId === 'radar.eng_mode',
                deviceKey: owner.deviceKey,
              };
              this.emit();
            }
            return {
              ok: true,
              opId,
              job,
              status: syncedStatus,
              rawStatus: syncedRawStatus,
              ...(actionId === 'radar.params_read'
                ? {
                    radarParams: syncedRawStatus && Object.hasOwn(syncedRawStatus, 'radar_params')
                      ? clone(syncedRawStatus.radar_params)
                      : null,
                    generation: owner.generation,
                    deviceKey: owner.deviceKey,
                    bootId: owner.bootId,
                    configuredModel: owner.configuredModel,
                  }
                : {}),
            };
          }
          if (job.state === 'failed') {
            try { await this.refreshStatus(owner); } catch { /* keep terminal job failure */ }
            const reason = job.error?.code || 'failed';
            recordFailed(jobId, reason);
            return { ok: false, reason, job };
          }
        }
        await this.wait(200);
      }
      const timeoutReason = jobIdentityMismatch ? 'job_identity_mismatch' : 'timeout';
      if (isWrite) {
        recordUnknown(jobId, timeoutReason, true);
        return { ok: false, unknown: true, reason: timeoutReason };
      }
      recordFailed(jobId, timeoutReason);
      return { ok: false, reason: timeoutReason };
    } finally {
      this.endFlow(flowId);
    }
  }

  async pollJob(jobId) {
    const frame = await this.call(() => this.client.request(CODE.JOB_GET, { job_id: jobId }));
    if (!frame.json || frame.json.ok !== true) return { ok: false, reason: 'job_get_failed' };
    const job = frame.json.result;
    if (!job || job.found === false || !job.job_id) {
      const unknown = { job_id: jobId, state: 'unknown', action_id: 'job', op_id: null, verified: false };
      this.jobs = mergeJob(this.jobs, unknown);
      this.emit();
      return { ok: true, job: unknown };
    }
    const verified = job.state === 'succeeded';
    this.jobs = mergeJob(this.jobs, Object.assign({}, job, { verified }));
    this.emit();
    return { ok: true, job: Object.assign({}, job, { verified }) };
  }

  async refreshAfterResume() {
    if (!this.client) return { ok: false, reason: 'not_attached' };
    this.client.poll(this.now());
    if (!this.client.sessionLive || this.client.sessionExpired(this.now())) {
      this.markSessionExpired('session_expired');
      this.emit();
      return { ok: false, reason: 'session_expired', rehello: true };
    }
    try {
      await this.client.ping();
      this.layers.protocol = 'online';
      this.emit();
      return { ok: true };
    } catch (error) {
      const message = error && error.message ? error.message : 'ping_failed';
      const attempt = this.currentAttempt();
      if (attempt) attempt.heartbeat.failure = message;
      this.markSessionExpired('session_expired');
      this.emit();
      return { ok: false, reason: message, rehello: true };
    }
  }

  setPublishedBuild(info) {
    const commit = info && typeof info.commit === 'string' ? info.commit : '';
    this.publishedBuild = /^[0-9a-f]{40}$/i.test(commit) ? {
      commit: commit.toLowerCase(),
      repository: typeof info.repository === 'string' ? info.repository : null,
      componentPin: typeof info.componentPin === 'string' ? info.componentPin : null,
    } : null;
  }

  buildIdentity() {
    if (this.publishedBuild) {
      return {
        status: 'published',
        commit: this.publishedBuild.commit,
        repository: this.publishedBuild.repository,
        component_pin: this.publishedBuild.componentPin,
      };
    }
    return {
      status: 'unknown',
      commit: null,
      note: 'No published build-info.json. This is not a commit SHA.',
    };
  }

  diagnosticExport(options = {}) {
    const includeNetwork = options.includeNetwork === true;
    const wifi = this.wifi ? Object.assign({}, this.wifi) : null;
    if (!includeNetwork && wifi) {
      wifi.ssid = wifi.ssid ? '[hidden]' : wifi.ssid;
      wifi.ip = wifi.ip ? '[hidden]' : wifi.ip;
      for (const key of ['mac_address','bssid']) if (wifi[key]) wifi[key] = '[hidden]';
    }
    const identity = this.currentAttempt() && this.identity ? {
      configured_model: this.identity.configured_model,
      dimension: this.identity.dimension,
      firmware_version: this.identity.firmware_version,
      radar_firmware_version: this.identity.radar_firmware_version ?? null,
      protocol: this.identity.protocol,
    } : null;
    return redact({
      exported_at: new Date().toISOString(),
      diagnostic_format: 'connection-summary-1',
      build: this.buildIdentity(),
      mode: this.mode,
      simulation: this.mode !== 'hardware',
      identity,
      connection: {
        responses: 'Accepted response frames after protocol checks. Error frames count. Write failures, timeouts, and events do not.',
        lastInit: 'Last initialization step that succeeded. Starting the heartbeat timer is not one of these steps.',
        heartbeat: 'scheduled means the timer started. okCount and lastOkMs change only after a successful PING response.',
        transport_closed: 'The transport was closed. This does not prove an unplug or a physical USB fault.',
        session_expired: 'The session lease ended. That alone does not prove a PING failed.',
        attempts: this.connectionSummary(),
      },
      layers: this.snapshot().layers,
      config_revision: this.configRevision,
      cap_revision: this.capRevision,
      status: this.status,
      wifi,
      log_count: this.logs.length,
      logs: this.logs.slice(-40).map((entry) => ({
        level: entry.level,
        source: entry.source,
        message: String(entry.message || '').slice(0, 240),
        sample_ms: entry.sample_ms,
      })),
      pending: pendingSummary(this.save),
      observation_count: this.observations.length,
    });
  }

  async stop() {
    const client = this.client;
    this.client = null;
    this.flow = null;
    this.settleStoppedSave();
    if (client) {
      try {
        if (client.sessionLive && !client.inflight()) await this.call(() => client.request(CODE.SESSION_CLOSE, {}), false);
      } catch (error) { /* link may already be gone */ }
      client.disconnect();
    }
    if (this.transport && this.transport.close) {
      try { await this.transport.close(); } catch (error) { /* already closed */ }
    }
    if (this.detach) {
      try { this.detach(); } catch (error) { /* ignore */ }
    }
    this.capabilities = [];
    this.capRevision = null;
    this.configItems = [];
    this.configRevision = null;
    this.incomingConfig = null;
    this.fieldErrors = {};
    const activeKey = radarOpKey(this.identity);
    const activePending = this.getPendingRadarWrite(activeKey);
    if (activePending && activePending.state === 'running') {
      const nextPending = this.transitionPendingRadarWrite(
        activeKey,
        activePending.opId,
        activePending.txSeq ?? null,
        'unknown',
        { reason: 'disconnected_during_write' },
      );
      if (nextPending && (!this.radarOp || this.radarOp.opId === activePending.opId)) {
        this.radarOp = clone(nextPending);
      }
    } else if (activePending && activePending.state === 'unknown' && this.radarOp?.opId === activePending.opId && this.radarOp?.state === 'running') {
      this.radarOp = clone(activePending);
    } else if (this.radarOp && this.radarOp.state === 'running' && this.radarOp.actionId !== 'radar.params_set') {
      this.radarOp = { ...this.radarOp, state: 'failed', reason: 'disconnected' };
    }
    this.lastCommittedRadarWrite = null;
    this.clearWifiTimer();
    if (this.wifi) this.wifi = Object.assign({}, this.wifi, { current: false, historical: true });
    this.wifiTask = null;
    this.transport = null;
    this.wifiScan = null;
    this.detach = null;
    this.rememberAttemptIdentity();
    this.finishAttempt(this.layers.protocol === 'session_expired' ? 'session_expired' : 'transport_closed');
    this.fwRefreshAttempts = 0;
    this.fwRefreshInflight = false;
    this.radarFirmwareRefreshEligible = false;
    this.layers = Object.assign({}, this.layers, {
      port: 'closed',
      protocol: 'offline',
      radar: this.telemetry ? 'stale' : 'unknown',
      data: this.telemetry ? 'stale' : 'none',
    });
    this.emit();
  }

  settleStoppedSave() {
    if (this.save.phase === SAVE.committing) this.save = markUnknown(this.save, 'disconnected_during_commit');
    else if (this.save.phase === SAVE.reading && this.save.readPurpose === 'readback') {
      this.edited = Object.create(null);
      this.save = Object.assign({}, this.save, {
        phase: SAVE.persisted,
        message: 'persisted_readback_failed',
        opId: null,
        changes: null,
        readback: null,
        readPurpose: null,
      });
    } else if (this.save.phase === SAVE.reading) {
      this.save = Object.assign({}, this.save, {
        phase: this.hasEdits() ? SAVE.conflict : SAVE.failed,
        message: this.hasEdits() ? 'revision_conflict' : 'read_disconnected',
        opId: null,
        changes: null,
        readback: null,
        readPurpose: null,
      });
    } else if (this.save.phase === SAVE.recovering) {
      this.save = Object.assign({}, this.save, { phase: SAVE.unknown });
    } else if (this.save.phase === SAVE.validating) {
      this.save = Object.assign({}, this.save, { phase: SAVE.failed, message: 'disconnected', opId: null, changes: null });
    }
  }

  hasEdits() {
    return Object.keys(this.edited || {}).length > 0;
  }

  readStillCurrent(generation, flowId) {
    if (this.generation !== generation) return false;
    if (flowId != null && !this.ownsFlow(flowId)) return false;
    return true;
  }

  baselineChanged(items, revision) {
    if (String(revision) !== String(this.configRevision)) return true;
    if (items.length !== this.configItems.length) return true;
    const current = new Map(this.configItems.map((item) => [item.key, item.value]));
    for (const item of items) {
      if (!current.has(item.key)) return true;
      if (JSON.stringify(current.get(item.key)) !== JSON.stringify(item.value)) return true;
    }
    return false;
  }

  applyConfigSnapshot(items, revision) {
    if (this.hasEdits() && this.baselineChanged(items, revision)) {
      this.incomingConfig = {
        revision,
        items: items.map((item) => ({ key: item.key, value: clone(item.value) })),
      };
      this.save = Object.assign({}, this.save, { phase: SAVE.conflict, message: 'revision_conflict' });
      this.emit();
      return { ok: true, conflict: true, revision: this.configRevision, items: this.configItems };
    }
    if (this.hasEdits()) {
      if (this.save.phase === SAVE.conflict) this.save = Object.assign({}, this.save, { phase: SAVE.editing, message: null });
      this.incomingConfig = null;
      this.emit();
      return { ok: true, revision: this.configRevision, items: this.configItems };
    }
    this.configItems = items;
    this.configRevision = revision;
    this.draft = Object.fromEntries(items.map((item) => [item.key, clone(item.value)]));
    this.draftModel = this.identity?.configured_model || this.draftModel;
    this.edited = Object.create(null);
    this.incomingConfig = null;
    this.fieldErrors = {};
    this.save = Object.assign({}, this.save, {
      phase: SAVE.idle,
      baseRevision: revision,
      message: null,
      opId: null,
      changes: null,
      readback: null,
      readPurpose: null,
    });
    this.emit();
    return { ok: true, revision, items };
  }
}

function mergeJob(jobs, next) {
  if (!next || !next.job_id) return jobs;
  const index = jobs.findIndex((item) => item.job_id === next.job_id);
  const copy = jobs.slice();
  if (index >= 0) copy[index] = Object.assign({}, copy[index], next);
  else copy.push(next);
  return copy.slice(-12);
}

function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

function valuesMatch(items, changes) {
  if (!changes || typeof changes !== 'object') return false;
  for (const [key, value] of Object.entries(changes)) {
    const item = (items || []).find((entry) => entry.key === key);
    if (!item || JSON.stringify(item.value) !== JSON.stringify(value)) return false;
  }
  return true;
}

export { SAVE };
