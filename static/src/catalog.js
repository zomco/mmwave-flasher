import catalog from '../device-catalog.json' with { type: 'json' };
import candidates from '../candidate-catalog.json' with { type: 'json' };
const hardware = (rows) => rows.filter((r) => ['1D', '2D'].includes(r.dimension) && r.chipFamily === 'ESP32-C3');
export const radars = hardware(catalog.radars).filter((r) => r.status === 'Completed');
export function previewRadars(candidate) {
  if (candidate !== true) return radars;
  const extra = hardware(candidates.radars).filter((r) => r.status === 'Testing' && !radars.some((live) => live.id === r.id));
  return radars.concat(extra);
}
export const boards = catalog.boards.filter((b) => b.chipFamily === 'ESP32-C3' && b.uart.tx === 21 && b.uart.rx === 20);
export const textFor = (value, language) => value?.[language] ?? value?.en ?? '';
const GATE_MODELS = new Set(['ld2410b', 'ld2410c', 'ld2412', 'ld2420']);
export function capabilityLines(radar, language) {
  const zh = language === 'zh';
  const oneD = radar?.dimension === '1D';
  const lines = [
    oneD
      ? (zh ? '一维径向距离，页面不画真实平面坐标' : 'Radial distance only; the page does not invent a floor plan')
      : (zh ? '二维坐标和速度；目标编号不是稳定的人物身份' : 'Plan coordinates and speed; a target slot is not a stable identity'),
  ];
  if (oneD) lines.push(zh ? '固件计算近区域、远区域和距离过滤，并与原始存在分开显示' : 'Firmware reports near and far bands and the range filter separately from raw presence');
  else if (radar?.id === 'r60abd1') lines.push(zh ? '运动、体动、呼吸、心率和睡眠。睡眠大约每 10 分钟上报，不是医疗测量' : 'Motion, body movement, breathing, heart rate and sleep. Sleep is reported about every 10 minutes and is not medical');
  else lines.push(zh ? '已配置的区域占用会显示；没配置的区域不会写成无人' : 'Configured area occupancy is shown; an unconfigured area is not called empty');
  if (GATE_MODELS.has(radar?.id)) lines.push(zh ? '距离门能量和已读回的阈值在实时页只读显示。网页连接不会改写阈值、波特率或恢复出厂' : 'Gate energy and thresholds already read back are shown read-only. Connecting does not rewrite thresholds, baud rate, or factory settings');
  lines.push(oneD
    ? (zh ? '可在网页写入安装姿态和近远距离。没有二维多边形配置' : 'The page can save installation and near/far range. There is no polygon editor')
    : (zh ? '可在网页写入安装、边界和该型号支持的区域' : 'The page can save installation, the boundary and the areas this model supports'));
  lines.push(zh ? 'HA 卡片显示存在和位置。未知或不可用不是无人' : 'The Home Assistant card shows presence and position. Unknown is not nobody');
  lines.push(zh ? '这是软件发布，本轮没有真机验收' : 'This is a software release. It has not been accepted on hardware');
  return lines;
}
export function safeAssetPath(path) {
  return typeof path === 'string' && /^[a-zA-Z0-9_./-]+$/.test(path) && !path.startsWith('/') && !path.split('/').some((p) => p === '..' || p === '.' || p === '');
}
export function parseReleaseIndex(data) {
  if (data?.schemaVersion !== 1 || !Array.isArray(data.releases)) throw new Error('Invalid release index');
  const ids = new Set();
  return data.releases.map((r) => {
    if (r?.channel === 'stable') {
      if (r.hardwareTested != null && typeof r.hardwareTested !== 'boolean') throw new Error('Invalid release metadata');
      if (r.hardwareTested === true && (typeof r.hardwareTestEvidence !== 'string' || !r.hardwareTestEvidence.trim())) throw new Error('Invalid release metadata');
    }
    const stable = r?.channel === 'stable' && /^v\d+\.\d+\.\d+$/.test(r.version);
    const tagged = ['alpha', 'beta', 'local'].includes(r?.channel) && /^v?\d+\.\d+\.\d+-(alpha|beta|local)\.\d+$/.test(r.version) && r.version.includes(`-${r.channel}.`);
    if (!r || !(stable || tagged) || typeof r.id !== 'string' || r.id !== r.version || ids.has(r.id)
      || !/^[a-f0-9]{40}$/.test(r.sourceCommit) || !Number.isFinite(Date.parse(r.publishedAt))
      || !Array.isArray(r.firmware) || !r.firmware.length) throw new Error('Invalid release metadata');
    ids.add(r.id);
    const targets = new Set();
    for (const f of r.firmware) {
      if (!f || !safeAssetPath(f.manifest) || !f.manifest.startsWith(`firmware/${r.version}/`)
        || !Array.isArray(f.boardIds) || !f.boardIds.length || f.chipFamily !== 'ESP32-C3'
        || typeof f.radarId !== 'string' || !/^[a-f0-9]{64}$/.test(f.manifestSha256)
        || targets.has(f.radarId)) throw new Error('Invalid firmware metadata');
      targets.add(f.radarId);
    }
    return r;
  }).sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.version.localeCompare(a.version, undefined, { numeric: true }));
}
export function compatibleReleases(releases, radar, board) {
  if (!radar || !board || radar.status !== 'Completed' || radar.chipFamily !== board.chipFamily) return [];
  return releases.flatMap((r) => {
    const firmware = r.firmware.find((f) => f.radarId === radar.id && f.chipFamily === board.chipFamily && f.boardIds.includes(board.id));
    return firmware ? [{ ...r, firmware }] : [];
  });
}
export function candidateReleases(releases, radar, board) {
  if (!radar || !board || radar.status !== 'Testing' || radar.chipFamily !== board.chipFamily) return [];
  return releases.flatMap((r) => {
    if (r.channel !== 'local') return [];
    const firmware = r.firmware.find((f) => f.radarId === radar.id && f.chipFamily === board.chipFamily && f.boardIds.includes(board.id));
    return firmware ? [{ ...r, firmware }] : [];
  });
}
// This round has no approved way to grant hardwareTested. Only Beta is implicit.
export const defaultRelease = (releases) => releases.find((r) => r.channel === 'beta')?.id ?? '';
export async function verifyManifest(release, base, signal) {
  const folder = `${release.firmware.radarId}-ESP32-C3/`;
  if (!release.firmware.manifest.includes(`/${folder}`) && !release.firmware.manifest.startsWith(folder)) {
    throw new Error('Manifest does not belong to the selected radar');
  }
  const url = new URL(release.firmware.manifest, base);
  const response = await fetch(url, { signal, cache: 'no-cache' });
  if (!response.ok) throw new Error('Manifest unavailable');
  const bytes = await response.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('');
  if (hash !== release.firmware.manifestSha256) throw new Error('Manifest checksum mismatch');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error('Invalid flash manifest'); }
  if (manifest.version !== (release.binaryVersion || release.version)) throw new Error('Firmware version mismatch');
  const allowedNames = release.firmware.radarId === 'rd03e'
    ? ['mmwave-radar.rd03e', 'mmwave.rd03e', 'rd03e']
    : [`mmwave.${release.firmware.radarId}`, release.firmware.radarId];
  if (manifest.name && !allowedNames.includes(manifest.name)) {
    throw new Error('Manifest identity does not match the selected radar');
  }
  const build = manifest.builds?.find((b) => b.chipFamily === release.firmware.chipFamily);
  if (!build?.parts?.length || build.parts.some((p) => !safeAssetPath(p.path) || !Number.isInteger(p.offset) || p.offset < 0)) throw new Error('Invalid flash manifest');
  return url.href;
}
