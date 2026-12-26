import { useState } from 'react';
import { api } from './client';
import type { LocalPack } from './basalt';

export interface MagnitudeModel {
  modelId: string;
  acquisitionState: { _tag: string; residencyState?: { _tag: string } };
}

export interface MagnitudePrepareResult {
  modelId?: string | null;
  models: MagnitudeModel[];
  requiresModelSelection: boolean;
  unsupported?: unknown[];
  warnings: unknown[];
  limitation: string;
}

export const magnitudeModelAvailable = (model: MagnitudeModel) =>
  model.acquisitionState._tag !== 'Unavailable' && !!model.acquisitionState.residencyState;

interface Selection {
  value: string;
  result?: MagnitudePrepareResult;
  busy: boolean;
  error: string;
}

/** Choices belong to a local model, never to the engine-wide service config. */
export function useMagnitudeSelection(model: LocalPack | undefined) {
  const [drafts, setDrafts] = useState<Record<string, Selection>>({});
  const id = model?.id ?? '';
  const saved = model?.magnitudeModelId ?? '';
  const selection = drafts[id] ?? { value: saved, busy: false, error: '' };
  const { value, result, busy, error } = selection;
  const ready = !!value && !busy && !error && (!result || result.models.some(row => row.modelId === value && magnitudeModelAvailable(row)));

  async function scan() {
    if (!id || busy) return;
    setDrafts(prev => ({ ...prev, [id]: { ...selection, busy: true, error: '' } }));
    try {
      const next = await api.post<MagnitudePrepareResult>('/api/native/magnitude/models', { model: id });
      if (!Array.isArray(next.models) || next.models.some(row => typeof row.modelId !== 'string' || typeof row.acquisitionState?._tag !== 'string')) {
        throw new Error('Magnitude 扫描结果无效，请重试。');
      }
      // Preserve only an explicit choice. A returned default or sole candidate is not consent.
      setDrafts(prev => ({ ...prev, [id]: { value, result: next, busy: false, error: '' } }));
    } catch (cause) {
      setDrafts(prev => ({ ...prev, [id]: { ...selection, busy: false, error: cause instanceof Error ? cause.message : String(cause) } }));
    }
  }

  function choose(next: string) {
    if (busy || (next && !result?.models.some(row => row.modelId === next && magnitudeModelAvailable(row)))) return;
    setDrafts(prev => ({ ...prev, [id]: { ...selection, value: next } }));
  }

  return { ...selection, ready, scan, choose };
}
