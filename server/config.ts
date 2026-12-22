import type { TechPresetId } from '../shared/types.js';

export const CONFIG = {
  api: {
    host: '0.0.0.0',
    // Always bind to port 3000 so the platform proxy can reach the dev server.
    port: 3000,
  },
  default_tech: 'microwave_18ghz' as TechPresetId,
};
