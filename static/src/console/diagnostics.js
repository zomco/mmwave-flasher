// Unknown counters remain inspectable; adding firmware fields must not hide them.
export function diagnosticGroups(status, language) {
  const zh = language === 'zh';
  const groups = [
    { id: 'device', title: zh ? '运行与配置' : 'Runtime & configuration', keys: ['uptime_ms', 'config_revision', 'config_storage'] },
    { id: 'radar', title: zh ? '雷达通信' : 'Radar communication', keys: ['radar_link', 'radar_frames', 'radar_errors'] },
    { id: 'protocol', title: zh ? 'USB 与协议' : 'USB & protocol', keys: ['rx_frames', 'rx_crc_errors', 'rx_oversize', 'invalid_requests'] },
    { id: 'delivery', title: zh ? '数据发送与缓冲' : 'Delivery & buffering', keys: ['telemetry_coalesced', 'logs_dropped', 'tx_overflow'] },
    { id: 'other', title: zh ? '其他固件统计' : 'Other firmware counters', keys: [] },
  ];
  const metrics = ['uptime_ms', 'config_revision', 'config_storage', 'radar_link'];
  const entries = metrics.map(key => ({ key, value: status[key], counter: false }))
    .concat(Object.entries(status.counters || {}).map(([key, value]) => ({ key, value, counter: true })));
  for (const group of groups) group.items = [];
  for (const entry of entries) (groups.find(g => g.keys.includes(entry.key)) || groups.at(-1)).items.push(entry);
  return groups.filter(g => g.items.length);
}

export function diagnosticValue(key, value, language) {
  if (value == null) return '—';
  if (key === 'uptime_ms' && Number.isFinite(value) && value >= 0) {
    const seconds = Math.floor(value / 1000);
    return `${Math.floor(seconds / 3600)}:${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }
  const labels = language === 'zh' ? {
    healthy: '正常', partial: '部分数据可用', stale: '数据已过期',
    offline: '未连接', unknown: '未知', ok: '正常', ready: '就绪',
    persisted: '已持久保存', volatile: '仅在内存中', failed: '失败',
  } : {};
  return labels[value] || String(value);
}
