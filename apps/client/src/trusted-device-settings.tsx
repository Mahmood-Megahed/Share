import type { ClientModel, ClientSnapshot } from './runtime';
import type { Language } from './preferences';

export function TrustedDeviceSettings({ state, runtime, language }: { state: ClientSnapshot; runtime: ClientModel; language: Language }) {
  const saved = state.trustedDevices ?? [];
  const devices = [...saved, ...state.devices.filter((peer) => !saved.some((item) => item.deviceId === peer.id)).map((peer) => ({ deviceId: peer.id, name: peer.name, os: peer.os, type: peer.type }))];
  const ar = language === 'ar';
  return <section><p className='muted settings-empty'>{ar ? 'اسمح لأجهزتك فقط على شبكة محلية تثق بها. تُحفظ الثقة بمعرّف الجهاز؛ القبول التلقائي معطّل دائمًا في الوضع السحابي.' : 'Trust only your own devices on a LAN you trust. Trust is saved by device ID; auto-accept is always disabled in Cloud mode.'}</p>{!devices.length && <p className='muted settings-empty'>{ar ? 'لا توجد أجهزة معروفة بعد.' : 'No known devices yet.'}</p>}<ul className='trusted-list'>{devices.map((device) => <li key={device.deviceId}><label className='visibility-toggle'><span className='trusted-copy'><strong dir='auto'>{device.name}</strong><small>{ar ? 'جهاز موثوق' : 'Trusted Device'} · {device.os}</small></span><input type='checkbox' role='switch' aria-label={`${ar ? 'جهاز موثوق' : 'Trusted Device'}: ${device.name}`} checked={saved.some((item) => item.deviceId === device.deviceId)} onChange={(event) => runtime.setDeviceTrusted?.(device.deviceId, event.target.checked)} /></label></li>)}</ul></section>;
}
