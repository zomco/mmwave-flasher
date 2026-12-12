import React, { useState } from 'react';
import { radars } from '../catalog.js';

const examples = {
  r60abd1: 'x_entity: sensor.REPLACE_raw_x\ny_entity: sensor.REPLACE_raw_y\nz_entity: sensor.REPLACE_raw_z',
  ld2452: 'frame_entity: sensor.REPLACE_target_frame\npolygon_entity: text.REPLACE_polygon_config',
  ld2453: 'target_1_x_entity: sensor.REPLACE_target_1_x\ntarget_1_y_entity: sensor.REPLACE_target_1_y',
  ld2454: 'frame_entity: sensor.REPLACE_target_frame\npolygon_entity: text.REPLACE_zone_polygon',
};

export default function HomeAssistantSetup({ model, language }) {
  const zh = language === 'zh';
  const radar = radars.find(item => item.id === model?.toLowerCase());
  const [copied, setCopied] = useState('');
  const example = radar && examples[radar.id]
    ? `type: custom:mmwave-card\nradar_model: ${radar.id}\npresence_entity: binary_sensor.REPLACE_presence\n${examples[radar.id]}\nroom_w: 400\nroom_d: 350` : null;
  const copy = async () => {
    try { await navigator.clipboard.writeText(example); setCopied(zh ? '已复制' : 'Copied'); }
    catch { setCopied(zh ? '复制失败，请手动选择文本。' : 'Copy failed. Select the text manually.'); }
  };
  return <section className="soft-surface mt-5 p-5" data-testid="ha-setup">
    <h3 className="font-semibold">{zh ? '接入 Home Assistant（可选）' : 'Home Assistant (optional)'}</h3>
    <p className="muted mt-2 text-sm leading-6">{zh
      ? '设备联网后添加 ESPHome，再安装卡片。按钮会打开你的 HA 实例；不会自动完成添加或安装。'
      : 'After Wi-Fi connects, add ESPHome and install the card. These links open your HA instance; they do not automatically add or install anything.'}</p>
    <div className="mt-4 flex flex-wrap gap-3">
      <a className="secondary-button" href="https://my.home-assistant.io/redirect/config_flow_start/?domain=esphome" target="_blank" rel="noreferrer">{zh ? '添加 ESPHome 设备' : 'Add ESPHome device'} ↗</a>
      <a className="secondary-button" href="https://my.home-assistant.io/redirect/hacs_repository/?owner=zomco&repository=mmwave-card&category=plugin" target="_blank" rel="noreferrer">{zh ? '安装 MMWave Card（HACS）' : 'Install MMWave Card (HACS)'} ↗</a>
    </div>
    <p className="muted mt-3 text-xs leading-5">{zh
      ? '添加设备需要 HA 实例，通过 HACS 安装卡片还需先安装 HACS。若未自动发现设备，在 ESPHome 中填写上方 IP，端口 6053；启用 API 加密时使用该设备的密钥。'
      : 'Adding a device requires an HA instance; installing the card via HACS also requires HACS. If discovery is unavailable, enter the device IP above and port 6053 in ESPHome; use the device key if API encryption is enabled.'}</p>
    <details className="mt-4 text-sm">
      <summary className="cursor-pointer">{zh ? '卡片绑定与使用' : 'Card binding and use'}</summary>
      <p className="muted mt-3 leading-6">{zh
        ? '添加 MMWave Radar Card，选择当前设备并核对实体。1D 雷达查看存在和距离；2D 雷达按实际固件能力设置安装位置、方向、边界和区域，再通过“实时”检查效果。也可继续使用 HA 卡片的校准和实时验证。'
        : 'Add MMWave Radar Card, choose this device and verify entity bindings. Use presence and distance for 1D; for 2D, configure installation, orientation, boundaries and areas supported by the firmware, then check Live. HA card calibration and Live View remain available.'}</p>
      <a className="text-link mt-3 inline-block" href={radar?.cardDocs || 'https://github.com/zomco/mmwave-card'} target="_blank" rel="noreferrer">{zh ? '卡片配置说明' : 'Card configuration'} ↗</a>
      {example && <><p className="muted mt-3 text-xs">{zh ? '最小 YAML 示例（实体 ID 必须替换）' : 'Minimal YAML (replace entity IDs)'}</p><pre className="code-block mt-2"><code>{example}</code></pre><button className="secondary-button mt-2" onClick={copy}>{zh ? '复制' : 'Copy'}</button><span className="ml-3 text-xs" role="status">{copied}</span></>}
    </details>
  </section>;
}
