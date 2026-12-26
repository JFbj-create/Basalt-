import { useCallback, useEffect, useState } from 'react';
import { api } from './client';
export interface EngineConfig { executable: string; mode: 'managed' | 'service'; endpoint: string; serviceModel?: string; apiKey?: string; hasApiKey?: boolean; clearApiKey?: boolean; gpuLayers: number | 'auto'; threads?: number; batch?: number; backend?: 'auto' | 'cpu' | 'cuda12' | 'cuda13' | 'vulkan'; variant?: 'standard' | 'q4_lite' }
export interface EngineRow { id: string; name: string; repo: string; formats: string[]; description: string; summary: string; backends?: string[]; backend?: string | null; compatibility?: string; installable?: boolean; installation?: string; unavailableReason?: string; hardwareIssue?: string | null; kvCapability?: { label: string; activePaging: boolean }; service?: boolean; serviceStatus?: {state:'unchecked'|'ready'|'offline';message:string;checkedAt?:string}; notice?: string; installed: boolean; bundled: boolean; packageStatus?: 'cli-only' | 'source-only'; version?: string | null; config: EngineConfig; update?: { version?: string; current?: string; available?: boolean; comparisonKnown?: boolean; assetName?: string; downloadUrl?: string; message?: string; managedExternally?: boolean; error?: string }; job?: { id: string; state: string; percent: number; message: string } }
export interface EngineState { defaultEngine: string; engines: EngineRow[] }
export interface LocalPack { magnitudeModelId?: string; diffusion?: boolean; vae?: string; textEncoders?: string[]; modelKind?: 'checkpoint'|'diffusion'; id: string; name: string; alias: string; path: string; format?: string; architecture?: string; sourceContext?: number; file_bytes?: number; ready: boolean; missing: string[]; changed: string[]; engine: string; engineCompatibility?:Record<string,{supported:boolean;reason?:string;recommendedEngine?:string;requiresService?:boolean}>; max_context: number; gpuLayers?: number | 'auto'; vision_default?: boolean; companions?: { mmproj?: string; ple?: string; mtp?: string }; companionCandidates?: {name:string;path:string;role:string}[]; strataConfig?: {path:string;variant:string} | null; engineOptions?: Record<string, Record<string, number | string | boolean>> }
export interface ClientSettings { setupComplete: boolean; modelDirectory: string; defaultEngine: string }
export interface MarketDownload { id: string; repo: string; title?: string; state: string; phase?: string; verifyPercent?: number; total: number; downloaded: number; speed?:number; percent: number; message: string; path: string }
export function useBasaltData<T>(path: string | null, interval = 0) {
  const [data, setData] = useState<T | null>(null), [error, setError] = useState('');
  const refresh = useCallback(async () => { if (!path) return null; try { const d = await api.get<T>(path); setData(d); setError(''); return d; } catch (e) { setError(e instanceof Error ? e.message : String(e)); return null; } }, [path]);
  useEffect(() => { let active = true; void refresh(); const timer = interval ? setInterval(() => { if (active) void refresh(); }, interval) : undefined; return () => { active = false; clearInterval(timer); }; }, [refresh, interval]);
  return { data, error, refresh, setData };
}

export const engineLabel = (e: EngineRow) => `${e.name} · ${e.summary}`;

// Keep native settings aligned with the host's Basalt family routing.
export const isBasaltFamily = (engine: string | undefined) => engine === 'basalt' || engine === 'amperite' || engine === 'basalt-ada';

// These adapters have dedicated candidate generation in basalt-autotune.mjs.
export const supportsAutoTune = (engine: string) => isBasaltFamily(engine) || ['strata', 'llama.cpp', 'ollama', 'koboldcpp', 'powerinfer'].includes(engine);

export function supportsModel(engine: EngineRow, model: LocalPack) {
  const format = (model.format || model.path.split('.').pop() || 'gguf').toLowerCase();
  return engine.installed && engine.id !== 'comfyui' && !model.diffusion && engine.formats.includes(format) && model.engineCompatibility?.[engine.id]?.supported !== false;
}

/** Resolve saved choices against the same available engines shown by the control. */
export function modelEngine(engines: EngineRow[], model: LocalPack | undefined, preferred = '') {
  if (!model) return '';
  const available = engines.filter(engine => supportsModel(engine, model));
  return [preferred, model.engine].find(id => available.some(engine => engine.id === id)) || available[0]?.id || '';
}
